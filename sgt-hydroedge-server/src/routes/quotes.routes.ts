// =============================================================================
// routes/quotes.routes.ts — quotation creation for SGT staff.
// -----------------------------------------------------------------------------
// Mounted at /api/v1/quotes:
//     POST /quotes/resolve    kVA -> model + rate. No side effects.
//     POST /quotes            create the ERPNext Quotation
//     GET  /quotes            list (from our mirror)
//     GET  /quotes/:erpName   the authoritative document, read from ERPNext
//
// director and sales; a distributor reaches the portal equivalents instead
// and never touches ERPNext directly.
//
// Resolution and creation are deliberately SEPARATE calls. Resolving is
// free and idempotent, so the UI can preview as the user types; creating
// writes to ERPNext and must be an explicit act.
// =============================================================================

import type { FastifyInstance, FastifyRequest } from 'fastify'
import { query, pool } from '../db/pool.js'
import { requireRole } from '../auth/guard.js'
import { resolveForKva } from '../domain/quotePricing.js'
import {
  gdRow, gdAmcRow, resolveGreenDrive, GREENDRIVE_TERMS, GREENDRIVE_EXPORT_TERMS,
  GREENDRIVE_EVALUATION_TERMS, GD_CATALOGUE,
  GD_DEALER_SHARE_OF_PRICE_PCT,
  GD_INSTALL_ITEM, GD_INSTALL_INR, gdActorFor, checkGdDiscount, GD_DISCOUNT_CAPS,
} from '../domain/greenDrive.js'
import { inspectGstin } from '../domain/gstin.js'
import {
  checkDiscount, checkDiscountAmount, actorFor, DISCOUNT_CAPS,
  amcItemCode, AMC_PCT, AMC_TERMS,
} from '../domain/quoteDiscount.js'
import {
  sendQuotation, mailProvider, isEmail,
  defaultQuoteSubject, defaultQuoteMessage, defaultQuoteMessageText, textToHtml,
} from '../services/quoteMail.js'
import { cleanSpec, SPEC_FIELDS } from '../domain/quoteSpec.js'
import { termsToText, textToTerms } from '../domain/quoteTerms.js'
import { clausesToHtml, withExportClauses, withNotForResale, EVALUATION_TERMS, GREENDRIVE_QUOTATION_TERMS } from '../domain/dealerTerms.js'
import {
  daasFigures, daasTerms, DAAS_TENURES, DAAS_LOCK_IN_MONTHS, DAAS_DOWN_PCT, DAAS_RATE_PCT,
  DAAS_MAX_DISCOUNT_PCT,
  DAAS_UPFRONT_ITEM, DAAS_RENT_ITEM, daasItemNames, daasDescriptions, type DaasTermsLine,
} from '../domain/daas.js'
import { mayApproach, claimCustomer, claimBlockedPayload } from '../domain/customerClaim.js'
import {
  createQuotation, updateQuotation, quotationIsDraft,
  itemPrice, fetchQuotation, listTermsTemplates, fetchTerms,
  searchCustomers, ensureQuotationCustomer, updateQuotationCustomer,
  findCustomerAddress, upsertCustomerAddress, hasAddress,
  fetchQuotationPdf, fetchQuotationSummaries, lookupGstin,
  type CustomerPatch, type AddressInput,
  listQuotationAttachments, uploadQuotationAttachment, deleteQuotationAttachment,
  uploadPublicImage,
  type CreateQuotationInput, type CreateQuotationLine,
} from '../services/erpQuotation.js'

const staff = requireRole('director', 'sales')

function actor(req: FastifyRequest) {
  return { id: req.user?.sub ?? null, name: req.user?.name ?? null }
}

/**
 * One machine the customer is being quoted for.
 *
 * A quotation may carry several — three DGs of three different ratings is
 * one enquiry and should be one document, not three.
 */
export interface QuoteLineBody {
  kva?: number | string
  /** GreenDrive only: 'One' | 'Neo' | 'Pro'. GreenX lines use kva. */
  model?: string
  qty?: number
  rate?: string | number | null
  /** Either a percentage OR a rupee amount. Percentage wins if both. */
  discountPct?: number | string | null
  discountAmount?: number | string | null
  /** 1, 2 or 3 — adds that model's AMC item. */
  amcYears?: number | null
  /** Optional make/model/dimensions, printed under the line. */
  spec?: Record<string, unknown> | null
  /** DaaS, per machine: buyout price after the tenure. Defaults to 30% of MRP. */
  buyout?: number | string | null
  /** DaaS, per machine: AMC per year after a buyout. Defaults to 15% of MRP. */
  postAmc?: number | string | null
  /** DaaS, per machine: monthly rent if the rental continues. Blank omits the clause. */
  continuationRent?: number | string | null
}

export interface QuoteBody extends QuoteLineBody {
  /**
   * The lines. When absent, the top-level kva/qty/discount/amc fields are
   * read as a single line instead — every client that predates multi-line
   * quoting keeps working unchanged, and there is one code path below.
   */
  lines?: QuoteLineBody[]
  orgId?: number | null
  /** An existing ERPNext Customer. Required — quoting never creates one. */
  customerErpName?: string
  customer?: { name?: string; gstin?: string; state?: string; city?: string }
  validDays?: number
  termsTemplate?: string | null
  /** Raw markup. Sent by anything predating the plain-text editor. */
  termsHtml?: string | null
  /**
   * The terms as the user edited them: one clause per paragraph.
   * Converted here, so the screen never handles markup. Wins over
   * termsHtml when both arrive.
   */
  termsText?: string | null
  /**
   * 'auto' derives CGST+SGST vs IGST from the customer's GSTIN. The
   * explicit values are for customers ERPNext cannot place — an
   * individual with no GSTIN and no address on file.
   */
  taxMode?: 'auto' | 'in_state' | 'out_state'
  /** Absent means GreenX, which is every client that predates GreenDrive. */
  productLine?: 'GreenX' | 'GreenDrive'
  /** GreenDrive only: 'USD' for an export quotation (USD list prices, no GST). */
  currency?: 'INR' | 'USD'
  /** GreenDrive sale, India only: add the fixed installation charge (GD_INSTALL_INR) as one line. */
  installation?: boolean
  /** 'daas' rents instead of selling. Absent means a sale. */
  saleMode?: 'sale' | 'daas'
  /** DaaS: 1, 2 or 3 years. */
  tenureYears?: number
  /** DaaS: minimum lock-in, months. Defaults to 3. */
  lockInMonths?: number
  /** DaaS: date of the signed rental agreement, as it should print. */
  agreementDate?: string | null
  /** DaaS: include AMC for the tenure (first year free, the rest spread over the rent). Default true. */
  includeAmc?: boolean
  /** DaaS: the customer's name as the terms should state it. */
  customerName?: string | null
}

/**
 * Shared by both the staff and portal routes so the two cannot drift.
 * `forcedOrgId` is set by the portal to the caller's own org — staff may
 * choose one, a partner may not.
 */
/**
 * Flatten an org row into the block the print format renders.
 *
 * Snapshotted deliberately: the PDF must show the partner as they were
 * when the quotation was issued, not as they are whenever someone reprints
 * it. Looking this up in Jinja at print time would silently rewrite
 * documents the customer already has.
 */
function snapshotPartner(o: Record<string, any>): CreateQuotationInput['partner'] {
  const addr = [o.address_line1, o.address_line2, o.city, o.state, o.pincode]
    .map(x => String(x ?? '').trim()).filter(Boolean).join(', ')
  const contact = [o.contact_name, o.contact_mobile, o.contact_email]
    .map(x => String(x ?? '').trim()).filter(Boolean).join(' · ')

  // Where the customer pays. SGT no longer collects centrally — the
  // partner invoices and is paid — so the account has to be ON the
  // document rather than in a follow-up mail.
  //
  // Labelled, not just concatenated: an account number and an IFSC next
  // to each other with no labels is how money goes to the wrong place.
  // Omitted entirely when there is no account number, because a bank
  // block naming a branch and no account is worse than none at all.
  const bank = String(o.bank_account_number ?? '').trim()
    ? [
        o.bank_account_name ? `Account name: ${o.bank_account_name}` : null,
        `Account no: ${String(o.bank_account_number).trim()}`,
        o.bank_ifsc ? `IFSC: ${String(o.bank_ifsc).trim().toUpperCase()}` : null,
        [o.bank_name, o.bank_branch].map(x => String(x ?? '').trim()).filter(Boolean).join(', ') || null,
      ].filter(Boolean).join('\n')
    : null

  // The optional branch office — where they actually work, as against
  // the registered address the GST certificate points at. Null for the
  // partners who have none, which is most of them, and the letter head
  // then prints exactly what it printed before.
  const branchAddr = [
    o.branch_address_line1, o.branch_address_line2,
    o.branch_city, o.branch_state, o.branch_pincode,
  ].map(x => String(x ?? '').trim()).filter(Boolean).join(', ')
  // Phone and email ride along on the same line: a branch the customer
  // cannot ring is just a second address to ignore.
  const branchContact = [o.branch_phone, o.branch_email]
    .map(x => String(x ?? '').trim()).filter(Boolean).join(' · ')
  const branch = branchAddr
    ? [branchAddr, branchContact || null].filter(Boolean).join('\n')
    : null

  // The name the customer knows them by. For a proprietorship the LEGAL
  // name is the proprietor — Arjun Generators is legally "INDRA LOHAR" —
  // and printing a person's name where the customer expects a business
  // reads as a different company. The legal name stays on the record,
  // where the GSTIN and the dealer agreement need it.
  const display = String(o.trade_name ?? '').trim() || o.legal_name

  return {
    name: `${display}${o.code ? ` (${o.code})` : ''}`,
    address: addr || null,
    branch,
    contact: contact || null,
    gstin: o.gstin ?? null,
    bank,
  }
}

/**
 * The partner a quotation is raised under, as the print format needs them:
 * code (the ERPNext sales_partner), type, product line, and the snapshot
 * with logo and signature published to ERPNext. Null when the org is
 * unknown or inactive.
 *
 * Shared by the GreenX and GreenDrive paths, so a partner's letter head
 * and signature print the same on both.
 */
async function loadQuotePartner(req: FastifyRequest, orgId: number): Promise<{
  code: string
  orgType: string
  productLine: string
  snapshot: NonNullable<CreateQuotationInput['partner']>
} | null> {
  const { rows } = await query(
    `select id, code, org_type, legal_name, trade_name, gstin,
            address_line1, address_line2, city, state, pincode,
            branch_address_line1, branch_address_line2, branch_city,
            branch_state, branch_pincode, branch_phone, branch_email,
            contact_name, contact_mobile, contact_email,
            bank_account_name, bank_account_number, bank_ifsc,
            bank_name, bank_branch,
            logo_filename, logo_mime, logo_bytes, erp_logo_url,
            sign_filename, sign_mime, sign_bytes, erp_sign_url, signature_url,
            product_line
       from quote_service.org where id = $1 and is_active`, [orgId])
  if (!rows.length) return null
  const partnerSnapshot = snapshotPartner(rows[0])

  // The logo lives in our database; ERPNext needs its own copy to print
  // it. Upload once, remember the URL, reuse it on every later quote.
  //
  // Best effort throughout: a partner without a logo, or an upload that
  // fails, must never stop a quotation being raised. The document just
  // prints with SGT's mark alone, which is what happened before this
  // existed.
  //
  // The signature works the same way and is resolved alongside it. One
  // difference: a partner may have a hand-typed `signature_url` from
  // the agreement module instead of an uploaded file. The UPLOAD wins
  // where both exist, because that is the one they can change
  // themselves; the typed path is the fallback so the two partners
  // seeded by migrate_agreement_01 keep working untouched.
  const publish = async (
    kind: 'logo' | 'sign', cache: string | null, bytes: Buffer | null,
    fileName: string | null, mime: string | null,
  ): Promise<string | null> => {
    if (cache) return cache
    if (!bytes) return null
    try {
      const url = await uploadPublicImage(
        fileName ?? `${rows[0].code}-${kind}.png`, mime ?? 'image/png', bytes)
      await query(
        `update quote_service.org
            set ${kind === 'logo' ? 'erp_logo_url' : 'erp_sign_url'} = $2, updated_at = now()
          where id = $1`, [rows[0].id, url])
      return url
    } catch (err) {
      req.log.warn({ err, org: rows[0].code, kind },
        `partner ${kind} could not be published to ERPNext`)
      return null
    }
  }

  partnerSnapshot!.logo = await publish(
    'logo', rows[0].erp_logo_url ?? null, rows[0].logo_bytes ?? null,
    rows[0].logo_filename ?? null, rows[0].logo_mime ?? null)

  partnerSnapshot!.sign = await publish(
    'sign', rows[0].erp_sign_url ?? null, rows[0].sign_bytes ?? null,
    rows[0].sign_filename ?? null, rows[0].sign_mime ?? null)
    ?? (String(rows[0].signature_url ?? '').trim() || null)
  return {
    code: rows[0].code,
    orgType: rows[0].org_type,
    productLine: rows[0].product_line ?? 'GreenX',
    snapshot: partnerSnapshot!,
  }
}

/**
 * Turn the request into lines, whatever shape it arrived in.
 *
 * Blank rows are dropped rather than rejected: the form starts a new line
 * empty, and a user who adds one and changes their mind should not get a
 * validation error for a row they never filled in.
 */
function readLines(body: QuoteBody): QuoteLineBody[] {
  const raw = Array.isArray(body.lines) && body.lines.length
    ? body.lines
    : [{
        kva: body.kva, qty: body.qty, rate: body.rate,
        discountPct: body.discountPct, discountAmount: body.discountAmount,
        amcYears: body.amcYears, spec: body.spec,
      }]
  return raw.filter(l => String(l?.kva ?? '').trim() !== '')
}

export async function performQuotation(
  req: FastifyRequest,
  body: QuoteBody,
  opts: {
    forcedOrgId?: number | null
    via: 'crm' | 'portal'
    /**
     * Set to an existing quotation's name to REWRITE it rather than
     * create one. Everything below is identical either way — that is the
     * point: an edited quotation must be resolved, capped, taxed and
     * termed by exactly the code that produced the original, or the two
     * drift and nobody notices until a customer does.
     */
    updating?: string
  },
) {
  if (body.saleMode === 'daas') return performDaasQuotation(req, body, opts)
  if (body.productLine === 'GreenDrive') return performGreenDriveQuotation(req, body, opts)

  const who = actor(req)

  // A quotation attaches to a customer that ALREADY exists. Creating one is
  // a separate, deliberate act via POST /quotes/customers — otherwise a
  // mistyped name becomes permanent financial master data in ERPNext.
  const customerErpName = String(body.customerErpName ?? '').trim()
  if (!customerErpName) {
    return {
      ok: false as const, code: 400,
      payload: {
        error: {
          code: 'customer_required',
          message: 'Select an existing customer, or add one first. Quoting does not create customers.',
        },
      },
    }
  }

  const lineBodies = readLines(body)
  if (!lineBodies.length) {
    return {
      ok: false as const, code: 400,
      payload: {
        error: { code: 'no_lines', message: 'Add at least one machine, with its kVA rating.' },
      },
    }
  }

  // Resolve every line before creating anything. One unresolvable rating
  // fails the whole request — a partial quotation, silently missing the
  // 750 kVA set the customer asked about, is worse than none.
  const resolutions = await Promise.all(
    lineBodies.map(l => resolveForKva(l.kva, { erpRate: itemPrice })))
  const badIndex = resolutions.findIndex(r => !r.resolved)
  if (badIndex >= 0) {
    const bad = resolutions[badIndex] as Extract<typeof resolutions[number], { resolved: false }>
    return {
      ok: false as const, code: 422,
      payload: lineBodies.length === 1
        ? bad
        : { ...bad, lineIndex: badIndex, message: `Line ${badIndex + 1}: ${bad.message}` },
    }
  }
  const resolved = resolutions as Extract<typeof resolutions[number], { resolved: true }>[]

  // On an edit with no partner supplied, keep the one the quotation was
  // raised under. Silently dropping it would strip the sales partner,
  // and with it the commission, from a document nobody meant to change.
  let orgId = opts.forcedOrgId !== undefined ? opts.forcedOrgId : (body.orgId ?? null)
  if (opts.updating && opts.forcedOrgId === undefined && body.orgId === undefined) {
    const { rows } = await query(
      `select org_id from quote_service.quotation_ref where erp_name = $1`, [opts.updating])
    orgId = rows[0]?.org_id ?? null
  }

  // The last line of defence on customer ownership.
  //
  // The portal filters its search and refuses at "Add customer", but
  // both of those are screens. This is the write, and it is the only
  // check a hand-made request cannot go around — customerErpName
  // arrives in the body, so without this any partner could quote any
  // customer in ERPNext by posting their name directly.
  //
  // Portal only. SGT staff quoting from the CRM are never blocked: they
  // are the ones who arbitrate these disputes, and a claim is a rule
  // between partners, not a rule about SGT.
  if (opts.via === 'portal' && orgId) {
    if (!await mayApproach(customerErpName, orgId)) {
      return {
        ok: false as const, code: 409,
        payload: claimBlockedPayload(),
      }
    }
    // Quoting an unclaimed customer claims them. Otherwise a partner
    // who picked one out of search before this existed would keep
    // re-quoting an account no row ever attaches to them.
    await claimCustomer({
      erpCustomer: customerErpName, orgId,
      claimedBy: who.id, claimedByName: who.name,
      via: 'portal',
    })
  }

  // A partner code goes on the quotation as sales_partner so ERPNext
  // computes their commission. No org means SGT quoted directly.
  let salesPartner: string | null = null
  let commissionRate: number | null = null
  let orgType: string | null = null
  let partnerSnapshot: CreateQuotationInput['partner'] = null
  if (orgId) {
    const partner = await loadQuotePartner(req, orgId)
    if (!partner) {
      return {
        ok: false as const, code: 400,
        payload: { error: { code: 'bad_request', message: 'Unknown or inactive partner' } },
      }
    }
    // A GreenDrive partner sells GreenDrive only. Their commission, code
    // series and terms are all GreenDrive's; a GreenX quotation under
    // them would pay the wrong rate on the wrong product.
    if (partner.productLine === 'GreenDrive') {
      return {
        ok: false as const, code: 409,
        payload: {
          error: {
            code: 'wrong_product_line',
            message: `${partner.code} is a GreenDrive partner and can only raise GreenDrive quotations.`,
          },
        },
      }
    }
    salesPartner = partner.code
    orgType = partner.orgType
    partnerSnapshot = partner.snapshot
    commissionRate = Number(process.env.ERP_PARTNER_COMMISSION ?? '40.48')
  }

  // Discount authority follows the ORG raising the quote, not the login's
  // role — a dealer's cap must hold whether they raise it themselves or an
  // SGT user raises it on their behalf.
  //
  // Either form is accepted. The cap is a PERCENTAGE either way: an amount
  // is measured against the machine line so "₹2,00,000 off" cannot walk
  // past a 25% limit just because it was typed in rupees.
  //
  // And it is checked PER LINE, against that line's own machine value.
  // Checking it against the document total would let a deep discount on
  // one set hide behind two full-price ones.
  const actorKind = actorFor(orgType)
  const lines: CreateQuotationLine[] = []
  /** What we mirror locally, so our own screens can show the breakdown. */
  const lineSnapshots: Record<string, unknown>[] = []

  for (let i = 0; i < lineBodies.length; i++) {
    const l = lineBodies[i]
    const r = resolved[i]
    const qty = Math.max(1, Math.floor(Number(l.qty ?? 1)))
    const rate = l.rate ?? r.rate
    const machineLine = (Number(rate) || 0) * qty

    const usingAmount = l.discountPct == null || l.discountPct === ''
    const discount = usingAmount
      ? checkDiscountAmount(l.discountAmount, machineLine, actorKind)
      : checkDiscount(l.discountPct, actorKind)
    if (!discount.ok) {
      const message = lineBodies.length === 1
        ? discount.message
        : `Line ${i + 1} (${r.modelCode}): ${discount.message}`
      return {
        ok: false as const, code: 422,
        payload: {
          error: { code: 'discount_too_high', message },
          lineIndex: i,
          fields: usingAmount ? { discountAmount: message } : { discountPct: message },
        },
      }
    }

    // The user types a discount for the WHOLE line; ERPNext's discount_amount
    // is PER UNIT. Divide before sending, or a qty of 3 would take the figure
    // off three times over.
    const discountAmount = usingAmount ? Number((discount as any).amount ?? 0) : 0
    const discountPerUnit = discountAmount > 0 && qty > 0
      ? Math.round((discountAmount / qty) * 100) / 100
      : 0

    const amcYears = l.amcYears && AMC_TERMS.includes(Number(l.amcYears))
      ? Number(l.amcYears) : null
    const spec = cleanSpec(l.spec)

    lines.push({
      itemCode: r.modelCode,
      qty,
      rate,
      discountPct: usingAmount ? null : (discount.pct || null),
      discountAmountPerUnit: discountPerUnit || null,
      // Its own priced item per model per term, so the printed line shows a
      // list rate rather than a discount off zero.
      amc: amcYears ? { itemCode: amcItemCode(r.modelCode, amcYears), qty } : null,
      spec,
    })

    lineSnapshots.push({
      kva: Number(l.kva),
      modelId: r.modelId,
      modelCode: r.modelCode,
      ratingLabel: r.ratingLabel,
      qty,
      unitRate: rate ?? null,
      discountPct: discount.pct || null,
      discountAmount: discountAmount || null,
      amcYears,
      spec,
    })
  }

  const input: CreateQuotationInput = {
    customerErpName,
    lines,
    salesPartner,
    commissionRate,
    validDays: body.validDays,
    taxMode: body.taxMode ?? 'auto',
    termsTemplate: body.termsTemplate ?? null,
    // Text wins: it is what the person actually read and approved.
    termsHtml: body.termsText?.trim()
      ? textToTerms(body.termsText)
      : (body.termsHtml ?? null),
    raisedBy: who.name ? `${who.name}${who.id ? ` (user ${who.id})` : ''}` : null,
    raisedByOrg: salesPartner,
    raisedVia: opts.via === 'portal' ? 'Partner portal' : 'SGT CRM',
    partner: partnerSnapshot,
  }

  let created: Awaited<ReturnType<typeof createQuotation>>
  try {
    created = opts.updating
      ? await updateQuotation(opts.updating, input)
      : await createQuotation(input)
  } catch (e: any) {
    // A submitted quotation is refused by updateQuotation with an
    // explanation; that is a 409, not a 502 — the caller did nothing
    // wrong, the document simply moved on.
    const message = String(e?.message ?? e)
    if (opts.updating && /submitted/i.test(message)) {
      return {
        ok: false as const, code: 409,
        payload: { error: { code: 'not_editable', message } },
      }
    }
    throw e
  }

  // Mirror it locally. A failure here must NOT lose the quotation — it
  // already exists in ERPNext, which is the system of record.
  let mirrored = true
  // The flat columns describe the FIRST line — that is what the list
  // screens have always shown, and they keep showing it. The full
  // breakdown goes in `lines` alongside.
  const first = lineSnapshots[0]
  try {
    await pool.query(
      `insert into quote_service.quotation_ref
         (erp_name, org_id, input_kva, model_id, model_code, qty, unit_rate,
          net_total, grand_total, commission_rate, erp_customer, customer_name,
          customer_gstin, customer_state, status, raised_by, raised_by_name, raised_via,
          line_count, lines, tax_mode)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'draft',$15,$16,$17,$18,$19,$20)
       on conflict (erp_name) do update set
          org_id = excluded.org_id, input_kva = excluded.input_kva,
          model_id = excluded.model_id, model_code = excluded.model_code,
          qty = excluded.qty, unit_rate = excluded.unit_rate,
          net_total = excluded.net_total, grand_total = excluded.grand_total,
          commission_rate = excluded.commission_rate,
          erp_customer = excluded.erp_customer, customer_name = excluded.customer_name,
          customer_gstin = excluded.customer_gstin, customer_state = excluded.customer_state,
          status = excluded.status, raised_by = excluded.raised_by,
          raised_by_name = excluded.raised_by_name, raised_via = excluded.raised_via,
          line_count = excluded.line_count, lines = excluded.lines,
          tax_mode = excluded.tax_mode,
          updated_at = now()`,
      [created.erpName, orgId, first.kva, first.modelId, first.modelCode,
       first.qty, first.unitRate ?? null, created.netTotal, created.grandTotal, commissionRate,
       created.customer.erpName, created.customer.erpName, body.customer?.gstin ?? null,
       body.customer?.state ?? null, who.id, who.name, opts.via,
       lineSnapshots.length, JSON.stringify(lineSnapshots), created.taxMode],
    )
  } catch (err) {
    mirrored = false
    req.log.error({ err, erpName: created.erpName }, 'quotation created in ERPNext but not mirrored locally')
  }

  return {
    ok: true as const,
    payload: {
      data: {
        erpName: created.erpName,
        // First line at the top level, as it has always been, so the
        // success banner and anything else reading this keeps working.
        model: resolved[0].modelCode,
        ratingLabel: resolved[0].ratingLabel,
        coversUptoKva: resolved[0].coversUptoKva,
        qty: first.qty,
        rate: first.unitRate,
        lineCount: lineSnapshots.length,
        lines: lineSnapshots,
        netTotal: created.netTotal,
        grandTotal: created.grandTotal,
        discountPct: first.discountPct,
        discountAmount: first.discountAmount ?? created.discountAmount,
        amcYears: first.amcYears,
        taxTemplate: created.taxTemplate,
        taxMode: created.taxMode,
        addressWarning: created.addressWarning,
        termsTemplate: created.termsTemplate,
        termsWarning: created.termsWarning,
        totalTax: created.totalTax,
        taxWarning: created.taxWarning,
        commissionRate: created.commissionRate,
        totalCommission: created.totalCommission,
        customer: created.customer,
        salesPartner,
        mirrored,
        updated: !!opts.updating,
      },
    },
  }
}

/**
 * A GreenDrive quotation. Kept apart from performQuotation rather than
 * threaded through it, because almost nothing there applies: no kVA, no
 * discount, no AMC, no specification. What IS shared — the partner
 * snapshot, the ERPNext document builder, tax derivation, the mirror
 * table — is called, not copied.
 *
 * Raised by SGT staff (SGT-direct, or under a GreenDrive partner they
 * pick) and by GreenDrive partners on the portal, whose org is forced.
 * The price is fixed and already includes the partner's markup, so any
 * rate or discount in the body is ignored rather than trusted. The
 * partner's commission is that markup as a share of the price.
 */
async function performGreenDriveQuotation(
  req: FastifyRequest,
  body: QuoteBody,
  opts: { forcedOrgId?: number | null; via: 'crm' | 'portal'; updating?: string },
) {
  const who = actor(req)
  const fail = (code: number, errCode: string, message: string, extra: Record<string, unknown> = {}) => ({
    ok: false as const, code, payload: { error: { code: errCode, message }, ...extra },
  })

  const customerErpName = String(body.customerErpName ?? '').trim()
  if (!customerErpName) {
    return fail(400, 'customer_required',
      'Select an existing customer, or add one first. Quoting does not create customers.')
  }

  const picked = (Array.isArray(body.lines) ? body.lines : [])
    .filter(l => String(l?.model ?? '').trim() !== '')
  if (!picked.length) return fail(400, 'no_lines', 'Add at least one GreenDrive model.')

  const rows = picked.map(l => gdRow(l.model))
  const bad = rows.findIndex(r => !r)
  if (bad >= 0) {
    return fail(422, 'unknown_model',
      `Line ${bad + 1}: "${picked[bad].model}" is not a GreenDrive model — ` +
      `choose ${GD_CATALOGUE.map(r => r.model).join(', ')}.`, { lineIndex: bad })
  }

  // An edit must stay GreenDrive. Rewriting a GreenX quotation through
  // here would strip its partner, discounts and AMC without a word.
  if (opts.updating) {
    const { rows: was } = await query(
      `select product_line from quote_service.quotation_ref where erp_name = $1`, [opts.updating])
    if (was[0] && was[0].product_line !== 'GreenDrive') {
      return fail(409, 'wrong_product_line',
        `${opts.updating} is a GreenX quotation and cannot be edited as GreenDrive.`)
    }
  }

  // Whose quotation. The portal forces the caller's own org; staff may
  // pick one. On an edit with none supplied, keep the original partner.
  let orgId = opts.forcedOrgId !== undefined ? opts.forcedOrgId : (body.orgId ?? null)
  if (opts.updating && opts.forcedOrgId === undefined && body.orgId === undefined) {
    const { rows: was } = await query(
      `select org_id from quote_service.quotation_ref where erp_name = $1`, [opts.updating])
    orgId = was[0]?.org_id ?? null
  }
  if (opts.via === 'portal' && !orgId) {
    return fail(403, 'forbidden', 'This account is not linked to a partner.')
  }

  let partner: Awaited<ReturnType<typeof loadQuotePartner>> = null
  if (orgId) {
    partner = await loadQuotePartner(req, orgId)
    if (!partner) return fail(400, 'bad_request', 'Unknown or inactive partner')
    if (partner.productLine !== 'GreenDrive') {
      return fail(409, 'wrong_product_line',
        `${partner.code} is a GreenX partner and cannot raise GreenDrive quotations.`)
    }
  }

  // Discounts: checked before anything is written. The cap follows the org
  // on the quote — a distributor 40, a dealer 35, SGT direct 40.
  const gdActor = gdActorFor(partner?.orgType)
  const discounts: number[] = []
  for (let i = 0; i < picked.length; i++) {
    // Evaluation (40%) and complimentary (100%) units carry their own.
    const fixed = rows[i]!.fixedDiscountPct
    if (fixed !== undefined) { discounts.push(fixed); continue }
    const d = checkGdDiscount(picked[i].discountPct, gdActor)
    if (!d.ok) {
      return fail(422, 'discount_over_cap', `Line ${i + 1}: ${d.message}`,
        { lineIndex: i, fields: { discountPct: d.message }, maxDiscount: GD_DISCOUNT_CAPS[gdActor] })
    }
    discounts.push(d.pct)
  }

  // Customer ownership — the same rule, in the same place, as GreenX:
  // portal only, the write a hand-made request cannot go around.
  if (opts.via === 'portal' && orgId) {
    if (!await mayApproach(customerErpName, orgId)) {
      return { ok: false as const, code: 409, payload: claimBlockedPayload() }
    }
    await claimCustomer({
      erpCustomer: customerErpName, orgId,
      claimedBy: who.id, claimedByName: who.name,
      via: 'portal',
    })
  }

  // Export: priced from the USD list prices and quoted in USD with no GST.
  // The rupee rate only keeps ERPNext's INR books — it does not price.
  const usd = body.currency === 'USD'
  const staffOnly = rows.findIndex(r => r!.staffOnly)
  if (opts.via === 'portal' && staffOnly >= 0) {
    return fail(403, 'staff_only_model',
      `Line ${staffOnly + 1}: ${rows[staffOnly]!.label} can only be quoted by SGT.`, { lineIndex: staffOnly })
  }
  const exportOnly = rows.findIndex(r => r!.exportOnly)
  if (!usd && exportOnly >= 0) {
    return fail(422, 'export_only_model',
      `Line ${exportOnly + 1}: ${rows[exportOnly]!.label} is for export (USD) quotations only.`,
      { lineIndex: exportOnly })
  }
  if (usd && body.installation === true) {
    return fail(400, 'installation_india_only',
      'Installation is charged on India quotations only — an export is sold ex-factory. Untick it for an export quote.')
  }
  const usdInr = Number(process.env.ERP_USD_INR ?? '95')
  if (usd && !(usdInr > 0)) return fail(500, 'bad_config', 'ERP_USD_INR must be a positive number.')

  const resolved = await Promise.all(rows.map(r => resolveGreenDrive(r!, itemPrice)))

  // Export quotes take their own ERPNext template. Until it exists the
  // domestic wording is adapted in code instead, so nothing breaks before
  // erp_create_export_terms.ts has been run.
  const exportTemplate = usd ? await fetchTerms(GREENDRIVE_EXPORT_TERMS).catch(() => null) : null

  const lines: CreateQuotationLine[] = []
  const lineSnapshots: Record<string, unknown>[] = []
  picked.forEach((l, i) => {
    const r = resolved[i]
    const qty = Math.max(1, Math.floor(Number(l.qty ?? 1)))
    // AMC exactly as GreenX does it: its own priced item per model per
    // term (GreenDrive-One-AMC-2Y), priced by ERPNext's Item Price.
    const amcYears = l.amcYears && AMC_TERMS.includes(Number(l.amcYears))
      ? Number(l.amcYears) : null
    const discountPct = discounts[i] || null
    // A packed model's AMC is its ex-factory model's (15% of ex-factory).
    const amcRow = gdAmcRow(r.row)
    lines.push({
      itemCode: r.row.itemCode, qty,
      ...(usd ? { rate: r.row.usd, exactRate: true } : { rate: r.rate }),
      // Off the list price. The AMC below stays at full price — it is
      // priced from the list, as for GreenX.
      discountPct,
      amc: amcYears
        ? {
            itemCode: amcItemCode(amcRow.itemCode, amcYears), qty,
            // Export: 15% of the USD price a year, as the screen shows it.
            // The AMC Item Price is in rupees, so it cannot price this line.
            ...(usd ? { rate: Math.round(amcRow.usd * AMC_PCT / 100) * amcYears } : {}),
          }
        : null,
    })
    lineSnapshots.push({
      model: r.row.model, modelCode: r.row.itemCode, label: r.row.label,
      qty, unitRate: usd ? String(r.row.usd) : r.rate, rateSource: usd ? 'catalogue_usd' : r.rateSource,
      amcYears, currency: usd ? 'USD' : 'INR', discountPct,
    })
  })

  // Installation, when asked for: a fixed amount per quotation, not per
  // machine. Also kept out of lineSnapshots, for the same reason as P&F.
  const installation = body.installation === true ? GD_INSTALL_INR : null
  if (installation) {
    lines.push({ itemCode: GD_INSTALL_ITEM, qty: 1, rate: installation, exactRate: true })
  }

  // Nothing but evaluation / complimentary units: their own short terms.
  const evaluationOnly = rows.every(r => r!.notForResale)
  const termsTemplate = body.termsTemplate ?? (evaluationOnly ? GREENDRIVE_EVALUATION_TERMS : usd ? GREENDRIVE_EXPORT_TERMS : GREENDRIVE_TERMS)
  let termsHtml = body.termsText?.trim()
    ? textToTerms(body.termsText)
    : evaluationOnly && !body.termsTemplate && !body.termsHtml
      ? (await fetchTerms(GREENDRIVE_EVALUATION_TERMS).catch(() => null)) || clausesToHtml(EVALUATION_TERMS)
    : usd && !exportTemplate
      ? clausesToHtml(withExportClauses(GREENDRIVE_QUOTATION_TERMS))
      : (body.termsHtml ?? null)
  // An evaluation or complimentary unit must carry the not-for-resale
  // clause, so the template is read here to add it. Without the template
  // there is nothing safe to add it to: stop, rather than send a quotation
  // with only that clause or without it.
  if (rows.some(r => r!.notForResale)) {
    const base = termsHtml?.trim() ? termsHtml : await fetchTerms(termsTemplate).catch(() => null)
    if (!base?.trim()) {
      return fail(502, 'terms_unavailable', `Could not read the terms "${termsTemplate}" from ERPNext. Try again.`)
    }
    termsHtml = withNotForResale(base)
  }

  const input: CreateQuotationInput = {
    customerErpName,
    lines,
    salesPartner: partner?.code ?? null,
    commissionRate: partner ? GD_DEALER_SHARE_OF_PRICE_PCT : null,
    validDays: body.validDays,
    taxMode: body.taxMode ?? 'auto',
    // Domestic and export each use their own ERPNext template; the
    // template's text is read when the quotation is built. Text typed on
    // the screen wins. Fallback for an export with no export template yet:
    // the domestic clauses with Delivery (ex-factory), Taxes (LUT) and Payment
    // (USD wire) replaced.
    termsTemplate,
    termsHtml,
    raisedBy: who.name ? `${who.name}${who.id ? ` (user ${who.id})` : ''}` : null,
    raisedByOrg: partner?.code ?? null,
    raisedVia: opts.via === 'portal' ? 'Partner portal' : 'SGT CRM',
    partner: partner?.snapshot ?? null,
    exportCurrency: usd ? { code: 'USD', rate: usdInr } : null,
  }

  let created: Awaited<ReturnType<typeof createQuotation>>
  try {
    created = opts.updating ? await updateQuotation(opts.updating, input) : await createQuotation(input)
  } catch (e: any) {
    const message = String(e?.message ?? e)
    if (opts.updating && /submitted/i.test(message)) return fail(409, 'not_editable', message)
    if (installation && message.includes(GD_INSTALL_ITEM)) {
      return fail(500, 'install_item_missing',
        `ERPNext has no "${GD_INSTALL_ITEM}" item yet — run src/db/erp_create_pf_item.ts, ` +
        `or untick Installation. (${message})`)
    }
    throw e
  }

  // Mirror it. As for GreenX, a failure here must not lose a quotation
  // that already exists in ERPNext. It fails if migrate_quote_07 has not
  // been run — logged, and the document is still returned.
  let mirrored = true
  const first = lineSnapshots[0]
  try {
    await pool.query(
      `insert into quote_service.quotation_ref
         (erp_name, org_id, input_kva, model_id, model_code, qty, unit_rate,
          net_total, grand_total, commission_rate, erp_customer, customer_name,
          status, raised_by, raised_by_name, raised_via,
          line_count, lines, tax_mode, product_line)
       values ($1, $13, null, null, $2, $3, $4, $5, $6, $14, $7, $7,
               'draft', $8, $9, $15, $10, $11, $12, 'GreenDrive')
       on conflict (erp_name) do update set
          org_id = excluded.org_id, input_kva = null, model_id = null,
          model_code = excluded.model_code, qty = excluded.qty, unit_rate = excluded.unit_rate,
          net_total = excluded.net_total, grand_total = excluded.grand_total,
          commission_rate = excluded.commission_rate,
          erp_customer = excluded.erp_customer, customer_name = excluded.customer_name,
          status = excluded.status, raised_by = excluded.raised_by,
          raised_by_name = excluded.raised_by_name, raised_via = excluded.raised_via,
          line_count = excluded.line_count, lines = excluded.lines,
          tax_mode = excluded.tax_mode, product_line = 'GreenDrive',
          updated_at = now()`,
      [created.erpName, first.modelCode, first.qty, first.unitRate,
       created.netTotal, created.grandTotal, created.customer.erpName, who.id, who.name,
       lineSnapshots.length, JSON.stringify(lineSnapshots), created.taxMode,
       orgId, input.commissionRate ?? null, opts.via],
    )
  } catch (err) {
    mirrored = false
    req.log.error({ err, erpName: created.erpName },
      'GreenDrive quotation created in ERPNext but not mirrored locally')
  }

  return {
    ok: true as const,
    payload: {
      data: {
        erpName: created.erpName,
        productLine: 'GreenDrive',
        installation,
        model: first.modelCode,
        qty: first.qty,
        rate: first.unitRate,
        lineCount: lineSnapshots.length,
        lines: lineSnapshots,
        netTotal: created.netTotal,
        grandTotal: created.grandTotal,
        taxTemplate: created.taxTemplate,
        taxMode: created.taxMode,
        addressWarning: created.addressWarning,
        termsTemplate: created.termsTemplate,
        termsWarning: created.termsWarning,
        totalTax: created.totalTax,
        taxWarning: created.taxWarning,
        commissionRate: created.commissionRate,
        totalCommission: created.totalCommission,
        customer: created.customer,
        salesPartner: partner?.code ?? null,
        mirrored,
        updated: !!opts.updating,
      },
    },
  }
}

/**
 * A DaaS (rental) quotation, for GreenX or GreenDrive. Rules and the
 * reasoning behind them are in domain/daas.ts.
 *
 * Staff only, SGT-direct: SGT owns the equipment and bills the rent, so
 * there is no partner, commission, discount or claim to apply. The MRP is
 * resolved the same way a sale would resolve it — kVA for GreenX, model
 * for GreenDrive, ERPNext's Item Price first — and everything else is
 * derived from it here, never trusted from the screen.
 *
 * Each machine becomes two lines, as on the owner's proforma: the upfront
 * and ONE month's rent, so the document total is what the customer pays
 * before installation. The terms carry this quotation's figures and are
 * built per quotation.
 */
async function performDaasQuotation(
  req: FastifyRequest,
  body: QuoteBody,
  opts: { forcedOrgId?: number | null; via: 'crm' | 'portal'; updating?: string },
) {
  const who = actor(req)
  const fail = (code: number, errCode: string, message: string, extra: Record<string, unknown> = {}) => ({
    ok: false as const, code, payload: { error: { code: errCode, message }, ...extra },
  })

  if (opts.via === 'portal') return fail(403, 'daas_staff_only', 'DaaS quotations are raised by SGT.')
  if (opts.updating) {
    return fail(400, 'daas_not_editable', 'A DaaS quotation cannot be edited yet — raise a new one.')
  }

  const customerErpName = String(body.customerErpName ?? '').trim()
  if (!customerErpName) {
    return fail(400, 'customer_required',
      'Select an existing customer, or add one first. Quoting does not create customers.')
  }

  const years = Number(body.tenureYears)
  if (!(DAAS_TENURES as readonly number[]).includes(years)) {
    return fail(400, 'bad_tenure', `Choose a tenure of ${DAAS_TENURES.join(', ')} years.`)
  }
  const lockIn = Math.max(0, Math.floor(Number(body.lockInMonths ?? DAAS_LOCK_IN_MONTHS)))
  const productLine = body.productLine === 'GreenDrive' ? 'GreenDrive' : 'GreenX'

  const raw = Array.isArray(body.lines) ? body.lines : []
  const picked = productLine === 'GreenDrive'
    ? raw.filter(l => String(l?.model ?? '').trim() !== '')
    : raw.filter(l => String(l?.kva ?? '').trim() !== '')
  if (!picked.length) {
    return fail(400, 'no_lines', productLine === 'GreenDrive'
      ? 'Add at least one GreenDrive model.' : 'Add at least one machine, with its kVA rating.')
  }

  // A money field the user may leave blank: blank means "use the default".
  const money = (v: unknown): number | null | 'bad' => {
    if (v === null || v === undefined || String(v).trim() === '') return null
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : 'bad'
  }

  const termsLines: DaasTermsLine[] = []
  const lines: CreateQuotationLine[] = []
  const snaps: Record<string, unknown>[] = []
  for (let i = 0; i < picked.length; i++) {
    const l = picked[i]
    let label: string
    let mrp: number
    if (productLine === 'GreenDrive') {
      const row = gdRow(l.model)
      if (!row) return fail(422, 'unknown_model', `Line ${i + 1}: "${l.model}" is not a GreenDrive model.`, { lineIndex: i })
      if (row.exportOnly) return fail(422, 'export_only_model', `Line ${i + 1}: ${row.label} is for export (USD) sale quotations only.`, { lineIndex: i })
      const r = await resolveGreenDrive(row, itemPrice)
      label = row.label; mrp = Number(r.rate)
    } else {
      const r = await resolveForKva(l.kva, { erpRate: itemPrice })
      if (!r.resolved) return fail(422, r.reason, `Line ${i + 1}: ${r.message}`, { lineIndex: i })
      if (r.rate === null) return fail(422, 'no_price', `Line ${i + 1}: ${r.modelCode} has no price in ERPNext.`, { lineIndex: i })
      label = r.modelCode; mrp = Number(r.rate)
    }

    const qty = Math.max(1, Math.floor(Number(l.qty ?? 1)))
    const disc = l.discountPct == null || String(l.discountPct).trim() === '' ? 0 : Number(l.discountPct)
    if (!Number.isFinite(disc) || disc < 0 || disc > DAAS_MAX_DISCOUNT_PCT) {
      return fail(422, 'discount_too_high',
        `Line ${i + 1}: the DaaS discount must be between 0 and ${DAAS_MAX_DISCOUNT_PCT}%.`, { lineIndex: i })
    }
    const fig = daasFigures(mrp, years, disc, body.includeAmc !== false)
    const buyout = money(l.buyout), postAmc = money(l.postAmc), cont = money(l.continuationRent)
    if (buyout === 'bad' || postAmc === 'bad' || cont === 'bad') {
      return fail(400, 'bad_amount', `Line ${i + 1}: amounts must be positive numbers.`, { lineIndex: i })
    }

    termsLines.push({
      label, qty, fig,
      buyout: buyout ?? fig.buyoutDefault,
      postAmc: postAmc ?? fig.postAmcDefault,
      continuation: cont ?? fig.continuationDefault,
    })
    snaps.push({
      kva: productLine === 'GreenX' ? Number(l.kva) : null,
      model: productLine === 'GreenDrive' ? l.model : null,
      modelCode: label, qty, mrp, discountPct: fig.discountPct, price: fig.price, months: fig.months,
      upfront: fig.upfront, financed: fig.financed, emi: fig.emi,
      amc: fig.amc, amcYearly: fig.amcYearly, amcCharged: fig.amcCharged, amcMonthly: fig.amcMonthly,
      rent: fig.rent, totalOverTenure: fig.totalOverTenure,
      buyout: buyout ?? fig.buyoutDefault, postAmc: postAmc ?? fig.postAmcDefault,
      continuationRent: cont ?? fig.continuationDefault,
    })
  }

  // Two lines per machine, named and described as on the owner's final
  // offer. The descriptions ARE the Equipment Specification block the
  // print format shows, so they are built together, in order, with one
  // running heading number and the service note after the last machine.
  termsLines.forEach((t, i) => {
    const names = daasItemNames(t.label)
    const desc = daasDescriptions({
      label: t.label, qty: t.qty, fig: t.fig, n: i * 2 + 1, last: i === termsLines.length - 1,
    })
    // The discount shows in the table the way a GreenX sale shows it
    // (owner, 2026-10-14): list rate = the figure at full MRP, discount =
    // the difference, net = what is charged. Same tenure and AMC choice,
    // only the discount removed — so net is exactly t.fig's figure.
    const list = daasFigures(t.fig.mrp, t.fig.years, 0, t.fig.amc)
    lines.push(
      {
        itemCode: DAAS_UPFRONT_ITEM, itemName: names.upfront, qty: t.qty,
        rate: list.upfront, discountAmountPerUnit: list.upfront - t.fig.upfront,
        exactRate: true, description: desc.upfront,
      },
      {
        // One rent for the whole tenure; the first month is billed now.
        itemCode: DAAS_RENT_ITEM, itemName: names.rent, qty: t.qty,
        rate: list.rent, discountAmountPerUnit: list.rent - t.fig.rent,
        exactRate: true, description: desc.rent,
      },
    )
  })

  const customerName = String(body.customerName ?? '').trim() || customerErpName
  const termsHtml = clausesToHtml(daasTerms({
    productLine, customerName,
    agreementDate: String(body.agreementDate ?? '').trim() || null,
    lockInMonths: lockIn,
    lines: termsLines,
  }))

  const input: CreateQuotationInput = {
    customerErpName,
    lines,
    salesPartner: null,
    commissionRate: null,
    validDays: body.validDays,
    taxMode: body.taxMode ?? 'auto',
    // '' rather than null: null falls back to the GreenX sale template's
    // name, which would then sit on a rental quotation as its tc_name.
    termsTemplate: '',
    termsHtml,
    raisedBy: who.name ? `${who.name}${who.id ? ` (user ${who.id})` : ''}` : null,
    raisedByOrg: null,
    raisedVia: 'SGT CRM',
    partner: null,
  }
  const created = await createQuotation(input)

  let mirrored = true
  const first = snaps[0]
  try {
    await pool.query(
      `insert into quote_service.quotation_ref
         (erp_name, org_id, input_kva, model_id, model_code, qty, unit_rate,
          net_total, grand_total, commission_rate, erp_customer, customer_name,
          status, raised_by, raised_by_name, raised_via,
          line_count, lines, tax_mode, product_line, sale_mode)
       values ($1, null, $2, null, $3, $4, $5, $6, $7, null, $8, $9,
               'draft', $10, $11, 'crm', $12, $13, $14, $15, 'daas')
       on conflict (erp_name) do nothing`,
      [created.erpName, first.kva, first.modelCode, first.qty, first.rent,
       created.netTotal, created.grandTotal, created.customer.erpName, customerName,
       who.id, who.name, snaps.length, JSON.stringify(snaps), created.taxMode, productLine],
    )
  } catch (err) {
    mirrored = false
    req.log.error({ err, erpName: created.erpName },
      'DaaS quotation created in ERPNext but not mirrored locally')
  }

  return {
    ok: true as const,
    payload: {
      data: {
        erpName: created.erpName,
        productLine, saleMode: 'daas', tenureYears: years,
        lines: snaps,
        netTotal: created.netTotal,
        grandTotal: created.grandTotal,
        taxMode: created.taxMode,
        addressWarning: created.addressWarning,
        totalTax: created.totalTax,
        taxWarning: created.taxWarning,
        customer: created.customer,
        mirrored,
      },
    },
  }
}

/**
 * Create a customer, with the minimum needed for a usable quotation.
 *
 * Name alone is not enough: without a GSTIN or a state we cannot tell
 * in-state from inter-state, and the quotation silently comes out with no
 * GST. That is exactly how the first quotations went out at zero tax, so
 * one of the two is required here rather than discovered later.
 */
/** The address fields, off whatever shape the client sent. */
function readAddress(b: Record<string, any>): AddressInput {
  const src = (b.address ?? b) as Record<string, any>
  const s = (k: string) => String(src[k] ?? '').trim() || null
  return {
    line1: s('line1') ?? s('address_line1'),
    line2: s('line2') ?? s('address_line2'),
    city: s('city'),
    state: s('state'),
    pincode: s('pincode') ?? s('pin'),
    country: s('country') ?? 'India',
  }
}

const PIN_SHAPE = /^\d{6}$/

export async function createCustomerChecked(b: Record<string, any>) {
  const name = String(b.name ?? '').trim()
  const gstin = String(b.gstin ?? '').trim().toUpperCase()
  const address = readAddress(b)
  // The form sends the state inside the address; older callers send it at
  // the top level. Reading only the top level made "or pick a state" a
  // dead end: a customer without a GSTIN could never be added.
  const state = String(b.state ?? '').trim() || address.state || ''
  // A person buying in their own name. ERPNext's Customer carries this
  // distinction natively, and defaulting everyone to Company was putting
  // proprietors into the master data as firms that do not exist.
  const entityType = String(b.entityType ?? '').trim() === 'Individual'
    ? 'Individual' as const
    : 'Company' as const

  const fields: Record<string, string> = {}
  if (!name) fields.name = 'Customer name is required'
  if (entityType === 'Individual') {
    // A person buying in their own name has no GSTIN, but GST is still
    // charged on the sale: their state decides CGST+SGST or IGST
    // (owner asked 2026-12-15 why individuals were asked for a GSTIN).
    if (!state) fields.state = 'Enter their state — GST still applies, and the state decides CGST+SGST or IGST'
  } else if (!gstin && !state) {
    fields.gstin = 'Enter a GSTIN, or pick a state — one is needed to work out GST'
    fields.state = 'Enter a state, or a GSTIN — one is needed to work out GST'
  }
  if (gstin) {
    const g = inspectGstin(gstin)
    if (!g.valid) fields.gstin = g.message ?? 'GSTIN is not valid'
  }
  if (address.pincode && !PIN_SHAPE.test(address.pincode)) {
    fields.pincode = 'PIN code must be 6 digits'
  }
  if (Object.keys(fields).length) {
    return {
      ok: false as const, code: 422,
      payload: { error: { code: 'validation_failed', message: 'Some fields need attention' }, fields },
    }
  }

  // Nothing typed, but a GSTIN given: ask ERPNext what address is
  // registered against it rather than creating a customer with none.
  //
  // A customer with no Address produces a quotation with a blank address
  // block — the failure upsertCustomerAddress() exists to prevent,
  // arriving by a different door. The person filling this form already
  // typed the one field that knows the answer.
  //
  // Best effort, and it never overwrites: anything typed wins, because a
  // registered address and a delivery address are often not the same
  // place. `lookedUp` is reported so the screen can say where it came
  // from instead of an address appearing from nowhere.
  let resolvedAddress = address
  let lookedUp = false
  if (gstin && !hasAddress(address)) {
    try {
      const info = await lookupGstin(gstin)
      if (info?.address && hasAddress(info.address)) {
        resolvedAddress = info.address
        lookedUp = true
      }
    } catch { /* the address can always be typed */ }
  }

  const created = await ensureQuotationCustomer({
    name, gstin: gstin || null, state: state || null,
    city: resolvedAddress.city ?? null,
    entityType, address: resolvedAddress,
  })

  // Did the address actually land? A customer with none produces a
  // quotation with a blank address block, which is what happened before
  // any of this existed — so it is reported rather than assumed.
  let addressWritten = false
  try {
    addressWritten = !!(await findCustomerAddress(created.erpName))
  } catch { /* the check must not fail the creation */ }

  return {
    ok: true as const,
    payload: {
      data: {
        ...created,
        addressWritten,
        addressFromGstin: lookedUp,
        ...(hasAddress(resolvedAddress) && !addressWritten
          ? { note: 'The customer was created but the address could not be saved. Add it with "Fix details".' }
          : {}),
        ...(lookedUp && addressWritten
          ? { note: 'The registered address for that GSTIN was used. Check it with "Fix details" if they deliver elsewhere.' }
          : {}),
        ...(!hasAddress(resolvedAddress)
          ? { note: 'No address was saved, so quotations for this customer will print without one. Add it with "Fix details".' }
          : {}),
      },
    },
  }
}

/**
 * Correct an existing customer — in practice, a mistyped GSTIN.
 *
 * Shared by the CRM and the portal so a partner can fix their own
 * customer's details without anyone reaching into ERPNext.
 *
 * What this does NOT do is retrospectively fix quotations already
 * raised. A quotation captured the customer's tax position when it was
 * created; correcting the master now changes the NEXT one. The caller
 * is told so rather than left to discover it.
 */
export async function updateCustomerChecked(
  erpName: string, b: Record<string, unknown>,
) {
  const patch: CustomerPatch = {}
  const fields: Record<string, string> = {}

  if ('gstin' in b) {
    const gstin = String(b.gstin ?? '').trim().toUpperCase()
    if (gstin) {
      const g = inspectGstin(gstin)
      if (!g.valid) fields.gstin = g.message ?? 'GSTIN is not valid'
    }
    patch.gstin = gstin || null
  }
  if ('entityType' in b) {
    patch.entityType = String(b.entityType ?? '') === 'Individual' ? 'Individual' : 'Company'
  }

  const address = readAddress(b)
  if (address.pincode && !PIN_SHAPE.test(address.pincode)) {
    fields.pincode = 'PIN code must be 6 digits'
  }

  if (Object.keys(fields).length) {
    return {
      ok: false as const, code: 422,
      payload: { error: { code: 'validation_failed', message: 'Some fields need attention' }, fields },
    }
  }
  if (!Object.keys(patch).length && !hasAddress(address)) {
    return {
      ok: false as const, code: 400,
      payload: { error: { code: 'bad_request', message: 'Nothing to change' } },
    }
  }

  const changed: string[] = []
  if (Object.keys(patch).length) {
    const r = await updateQuotationCustomer(erpName, patch)
    changed.push(...r.changed)
  }

  // This is the repair path for every customer created before addresses
  // were written at all — which is why it CREATES one when missing
  // rather than only updating an existing row.
  if (hasAddress(address)) {
    const name = String(b.name ?? '').trim() || erpName
    await upsertCustomerAddress(erpName, name, address)
    changed.push('address')
  }

  return {
    ok: true as const,
    payload: {
      data: {
        erpName, changed,
        note: 'Quotations already raised keep the details they were created with. ' +
              'Raise a new one for the corrected address and figures.',
      },
    },
  }
}

/**
 * Reload a quotation into the shape the create form uses.
 *
 * Read from OUR mirror, not from ERPNext. ERPNext stores the outcome —
 * item codes, rates, amounts — but not the question: which kVA was
 * typed, whether the discount was entered as a percentage or in rupees,
 * what the specification said. Rebuilding the form from item codes would
 * lose all of it, so `lines` was written for exactly this.
 */
export async function loadForEdit(erpName: string) {
  const { rows } = await query(
    `select q.erp_name, q.org_id, q.lines, q.line_count, q.tax_mode,
            q.erp_customer, q.customer_name, q.status,
            o.code as org_code
       from quote_service.quotation_ref q
       left join quote_service.org o on o.id = q.org_id
      where q.erp_name = $1`, [erpName])
  const row = rows[0]
  if (!row) {
    return {
      ok: false as const, code: 404,
      payload: { error: { code: 'not_found', message: `${erpName} is not in the CRM's records` } },
    }
  }

  const draft = await quotationIsDraft(erpName)
  if (draft === null) {
    return {
      ok: false as const, code: 404,
      payload: { error: { code: 'not_found', message: `${erpName} no longer exists in ERPNext` } },
    }
  }

  const doc = await fetchQuotation(erpName).catch(() => null)

  return {
    ok: true as const,
    payload: {
      data: {
        erpName,
        editable: draft,
        // Said plainly, because "why is Save greyed out" is the next question.
        reason: draft ? null
          : `${erpName} has been submitted in ERPNext, so it can no longer be ` +
            `changed. Cancel and amend it there, or raise a new quotation.`,
        orgId: row.org_id ?? null,
        orgCode: row.org_code ?? null,
        taxMode: row.tax_mode ?? 'auto',
        customerErpName: row.erp_customer,
        customerName: row.customer_name,
        lines: Array.isArray(row.lines) ? row.lines : [],
        lineCount: row.line_count ?? 1,
        termsTemplate: doc?.tc_name ?? null,
      },
    },
  }
}

/** Everything the "fix details" panel needs to prefill itself. */
export async function customerDetail(erpName: string) {
  const [rows, address] = await Promise.all([
    searchCustomers(erpName).catch(() => [] as any[]),
    findCustomerAddress(erpName).catch(() => null),
  ])
  const hit = rows.find((c: any) => String(c.name) === erpName) ?? rows[0] ?? null
  return {
    erpName,
    customerName: hit?.customer_name ?? erpName,
    gstin: hit?.gstin ?? null,
    address,
  }
}

/**
 * Bring a page of mirror rows in line with ERPNext, which is the system of
 * record. Rows whose document no longer exists are removed; rows whose
 * document changed under them are refreshed.
 *
 * If ERPNext is unreachable the mirror is returned untouched — a network
 * blip must not look like every quotation was deleted.
 */
export async function reconcileQuotations(rows: any[]): Promise<any[]> {
  if (!rows.length) return rows
  const names = rows.map(r => String(r.erp_name))
  let live: Map<string, { customer_name: string; grand_total: string; status: string }>
  try {
    live = await fetchQuotationSummaries(names)
  } catch {
    return rows
  }

  const gone = names.filter(n => !live.has(n))
  if (gone.length) {
    await pool.query(
      `delete from quote_service.quotation_ref where erp_name = any($1)`, [gone])
  }

  const fresh = rows.filter(r => live.has(String(r.erp_name)))
  // Write the corrected snapshot back so the next read is right even if
  // ERPNext is briefly unreachable.
  for (const r of fresh) {
    const l = live.get(String(r.erp_name))!
    if (String(r.grand_total ?? '') !== l.grand_total ||
        String(r.customer_name ?? '') !== String(l.customer_name ?? '') ||
        String(r.status ?? '') !== l.status) {
      await pool.query(
        `update quote_service.quotation_ref
            set customer_name = $2, grand_total = $3, status = $4, updated_at = now()
          where erp_name = $1`,
        [r.erp_name, l.customer_name, l.grand_total, l.status])
      r.customer_name = l.customer_name
      r.grand_total = l.grand_total
      r.status = l.status
    }
  }
  return fresh
}

/**
 * Who a quotation goes to, and who is copied.
 *
 * The customer address defaults to whatever ERPNext already holds on the
 * quotation, so the common case needs no typing. SGT is always copied.
 * The partner is copied from their own org record, which means a
 * distributor is automatically on anything their dealer sends without
 * either of them having to remember.
 */
export async function buildRecipients(erpName: string, overrideTo?: string) {
  const doc = await fetchQuotation(erpName)
  const to: string[] = []
  const typed = String(overrideTo ?? '').trim()
  if (typed) {
    for (const part of typed.split(/[,;]/).map(x => x.trim()).filter(Boolean)) to.push(part)
  } else if (doc?.contact_email) {
    to.push(String(doc.contact_email).trim())
  }

  const cc = new Set<string>()
  const sgt = String(process.env.QUOTE_CC_SGT ?? '').trim()
  for (const a of sgt.split(/[,;]/).map(x => x.trim()).filter(Boolean)) cc.add(a)

  // The partner who raised it, and their parent if there is one.
  const { rows } = await query(
    `select o.contact_email as own, o.legal_name as partner_name,
            p.contact_email as parent
       from quote_service.quotation_ref q
       join quote_service.org o on o.id = q.org_id
       left join quote_service.org p on p.id = o.parent_id
      where q.erp_name = $1`, [erpName])
  for (const r of rows) {
    if (r.own) cc.add(String(r.own).trim())
    if (r.parent) cc.add(String(r.parent).trim())
  }
  const partnerName: string | null = rows[0]?.partner_name ?? null

  // Never copy someone we are already writing to.
  for (const t of to) cc.delete(t)

  // Everything already attached to the document. The dialog ticks them
  // on by default — a file someone deliberately attached to a quotation
  // is one they meant the customer to have.
  let attachments: Awaited<ReturnType<typeof listQuotationAttachments>> = []
  try {
    attachments = await listQuotationAttachments(erpName)
  } catch {
    // Never block a send on the attachment list.
  }

  const customerName = doc?.customer_name ?? ''
  const ctx = {
    erpName, customerName, partnerName,
    attachmentNames: attachments.map(a => a.fileName),
  }

  return {
    to: to.filter(isEmail),
    cc: [...cc].filter(isEmail),
    rejected: [...to, ...cc].filter(a => a && !isEmail(a)),
    customerName,
    grandTotal: doc?.grand_total ?? null,
    attachments,
    // Offered to the sender for editing, rather than applied behind
    // their back. Both surfaces get the identical wording.
    //
    // Two forms of the same letter: the send dialog edits the PLAIN TEXT
    // one, because nobody should have to proofread <p> tags before a
    // quotation goes out. The HTML is what the customer receives, and it
    // is derived from the text — see textToHtml.
    suggestedSubject: defaultQuoteSubject(ctx),
    suggestedMessageText: defaultQuoteMessageText(ctx),
    suggestedMessage: defaultQuoteMessage(ctx),
  }
}

export async function performSend(erpName: string, body: Record<string, any>) {
  const built = await buildRecipients(erpName, body.to)
  if (!built.to.length) {
    return {
      ok: false as const, code: 422,
      payload: {
        error: {
          code: 'no_recipient',
          message: 'No valid customer email. Enter one, or add it to the customer in ERPNext.',
        },
        rejected: built.rejected,
      },
    }
  }

  // `attachments` is a list of File names the sender ticked. Absent means
  // "all of them" — the common case, and what the dialog sends back
  // untouched. An explicit empty array means "none", which is why this
  // checks for the key rather than for truthiness.
  const chosen: string[] | null = Array.isArray(body.attachments)
    ? body.attachments.map((x: unknown) => String(x))
    : null
  const attachments = chosen === null
    ? built.attachments
    : built.attachments.filter(a => chosen.includes(a.name))

  const subject = String(body.subject ?? '').trim() || built.suggestedSubject

  // The dialog sends what the user actually typed — plain text — and says
  // so. It is converted here, at the last moment before sending, so the
  // stored Communication and the mail itself carry identical HTML.
  //
  // Default is 'html' so any caller predating the editor change keeps
  // working: it was passing HTML, and it still may.
  const typed = String(body.message ?? '').trim()
  const message = !typed
    ? built.suggestedMessage
    : body.messageFormat === 'text'
      ? textToHtml(typed)
      : typed

  const result = await sendQuotation({
    erpName, to: built.to, cc: built.cc, subject, message, attachments,
  })
  return {
    ok: true as const,
    payload: {
      data: {
        ...result,
        rejected: built.rejected,
        attached: attachments.map(a => a.fileName),
      },
    },
  }
}

/**
 * Take one uploaded file and put it on the quotation.
 *
 * Shared by the CRM and the portal so the size cap, the type list and the
 * error wording cannot drift between them.
 *
 * Sent as base64 JSON rather than multipart: it needs no new dependency,
 * and the route raises its own body limit to suit. The 15 MB ceiling is
 * on the DECODED bytes — what actually leaves as an email attachment.
 */
export const ATTACH_MAX_BYTES = Number(process.env.QUOTE_ATTACH_MAX_MB ?? '15') * 1024 * 1024

export async function performAttach(erpName: string, body: Record<string, any>) {
  const fileName = String(body.filename ?? body.fileName ?? '').trim()
  const base64 = String(body.base64 ?? body.content ?? '')
  const contentType = String(body.contentType ?? body.mimeType ?? 'application/octet-stream')

  if (!fileName) {
    return {
      ok: false as const, code: 400,
      payload: { error: { code: 'bad_request', message: 'A filename is required' } },
    }
  }
  if (!base64) {
    return {
      ok: false as const, code: 400,
      payload: { error: { code: 'bad_request', message: 'The file is empty' } },
    }
  }

  // Browsers hand back a data: URL from FileReader; accept either form.
  const raw = base64.includes(',') && base64.slice(0, 60).includes('base64,')
    ? base64.slice(base64.indexOf(',') + 1)
    : base64
  const bytes = Buffer.from(raw, 'base64')
  if (!bytes.length) {
    return {
      ok: false as const, code: 400,
      payload: { error: { code: 'bad_request', message: 'The file could not be decoded' } },
    }
  }
  if (bytes.length > ATTACH_MAX_BYTES) {
    return {
      ok: false as const, code: 413,
      payload: {
        error: {
          code: 'too_large',
          message: `${fileName} is ${(bytes.length / 1048576).toFixed(1)} MB — the limit is ` +
                   `${Math.round(ATTACH_MAX_BYTES / 1048576)} MB. Most mail servers reject more.`,
        },
      },
    }
  }

  const saved = await uploadQuotationAttachment(erpName, fileName, contentType, bytes)
  return { ok: true as const, payload: { data: saved } }
}

export default async function quotesRoutes(app: FastifyInstance) {
  // ---- Resolve — free, no side effects ---------------------------------
  app.post('/resolve', { preHandler: staff }, async (req, reply) => {
    const { kva, product } = (req.body ?? {}) as { kva?: unknown; product?: string }
    const r = await resolveForKva(kva, {
      productCode: product ?? 'GreenX',
      erpRate: itemPrice,
    })
    if (r.resolved) {
      // Real AMC prices from ERPNext, so the screen never guesses at a
      // figure the document will not carry.
      const options = await Promise.all(AMC_TERMS.map(async y => {
        const code = amcItemCode(r.modelCode, y)
        let rate: string | null = null
        try { rate = await itemPrice(code) } catch { /* not created yet */ }
        return { years: y, itemCode: code, rate }
      }))
      return reply.send({ data: { ...r, amcOptions: options } })
    }
    // `resolved: false` above the catalogue is a business outcome, not an
    // error — 200 with a structured reason, per the spec.
    return reply.send({ data: r })
  })

  // ---- Terms templates, for the picker ---------------------------------
  app.get('/terms', { preHandler: staff }, async (_req, reply) => {
    const list = await listTermsTemplates()
    const preferred = process.env.ERP_DEALER_TERMS ?? 'GreenX Dealer Quotation Terms'
    return reply.send({ data: { templates: list.map(t => t.name), default: preferred } })
  })

  app.get('/terms/:name', { preHandler: staff }, async (req, reply) => {
    const { name } = req.params as { name: string }
    const html = await fetchTerms(name)
    if (html === null) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such terms template' } })
    }
    // Both forms: `text` is what the editor shows, `terms` is what the
    // document carries. The screen edits the first and never sees the second.
    return reply.send({ data: { name, terms: html, text: termsToText(html) } })
  })

  // ---- Commercial limits the UI needs to label its controls -------------
  app.get('/limits', { preHandler: staff }, async (_req, reply) => {
    return reply.send({
      data: {
        discountCaps: DISCOUNT_CAPS, amcPct: AMC_PCT, amcTerms: AMC_TERMS,
        attachMaxMb: Math.round(ATTACH_MAX_BYTES / 1048576),
      },
    })
  })

  // ---- The specification form, generated from one definition ------------
  // Served rather than duplicated in the frontend: these fields will be
  // revised, and a form built from this list changes with it.
  app.get('/spec-fields', { preHandler: staff }, async (_req, reply) => {
    return reply.send({ data: SPEC_FIELDS })
  })

  // ---- Customers: search, and explicit creation ------------------------
  app.get('/customers', { preHandler: staff }, async (req, reply) => {
    const { q } = (req.query ?? {}) as { q?: string }
    return reply.send({ data: await searchCustomers(String(q ?? '')) })
  })

  // What is registered against a GSTIN. Powers the "look it up" button on
  // the add-customer form, so the address is visible and correctable
  // BEFORE the customer is created rather than appearing afterwards.
  //
  // Always 200: an unknown GSTIN, a site without india_compliance and a
  // government service that is down are all the same thing here — no
  // answer — and none of them is an error the user caused.
  app.get('/gstin/:gstin', { preHandler: staff }, async (req, reply) => {
    const { gstin } = req.params as { gstin: string }
    const g = inspectGstin(gstin)
    if (!g.valid) {
      return reply.send({ data: { found: false, message: g.message ?? 'GSTIN is not valid' } })
    }
    const info = await lookupGstin(gstin).catch(() => null)
    return reply.send({
      data: info
        ? { found: true, ...info }
        : {
            found: false,
            message: 'No details came back for that GSTIN. Type the address instead.',
          },
    })
  })

  app.post('/customers', { preHandler: staff }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string>
    const result = await createCustomerChecked(b)
    if (!result.ok) return reply.code(result.code).send(result.payload)
    return reply.code(201).send(result.payload)
  })

  app.get('/customers/:erpName', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    return reply.send({ data: await customerDetail(erpName) })
  })

  // Fix a customer's details — a mistyped GSTIN or a missing address.
  app.patch('/customers/:erpName', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    try {
      const r = await updateCustomerChecked(erpName, (req.body ?? {}) as Record<string, unknown>)
      if (!r.ok) return reply.code(r.code).send(r.payload)
      return reply.send(r.payload)
    } catch (e: any) {
      req.log.error({ err: e, erpName }, 'customer update failed')
      return reply.code(502).send({
        error: { code: 'update_failed', message: String(e?.message ?? e).slice(0, 300) },
      })
    }
  })

  // ---- The rendered PDF, proxied ---------------------------------------
  app.get('/:erpName/pdf', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    try {
      const buf = await fetchQuotationPdf(erpName)
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `inline; filename="${erpName}.pdf"`)
        .send(Buffer.from(buf))
    } catch (e: any) {
      // Log the whole thing: the browser only ever sees the status code, and
      // a bare 502 tells nobody why ERPNext could not render.
      req.log.error({ err: e, erpName }, 'quotation PDF render failed')
      return reply.code(502).send({
        error: { code: 'pdf_failed', message: String(e?.message ?? e).slice(0, 300) },
      })
    }
  })

  // ---- Attachments -----------------------------------------------------
  // Extra documents that go out WITH the quotation PDF. Held on the
  // ERPNext Quotation itself, so what was sent stays visible next to the
  // document six months later.
  app.get('/:erpName/attachments', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    return reply.send({ data: await listQuotationAttachments(erpName) })
  })

  app.post('/:erpName/attachments', {
    preHandler: staff,
    // Base64 inflates by a third, and Fastify's default cap is 1 MB.
    bodyLimit: ATTACH_MAX_BYTES * 2,
  }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    try {
      const r = await performAttach(erpName, (req.body ?? {}) as Record<string, any>)
      if (!r.ok) return reply.code(r.code).send(r.payload)
      return reply.code(201).send(r.payload)
    } catch (e: any) {
      req.log.error({ err: e, erpName }, 'quotation attachment upload failed')
      return reply.code(502).send({
        error: { code: 'attach_failed', message: String(e?.message ?? e).slice(0, 300) },
      })
    }
  })

  app.delete('/:erpName/attachments/:fileName', { preHandler: staff }, async (req, reply) => {
    const { erpName, fileName } = req.params as { erpName: string; fileName: string }
    const gone = await deleteQuotationAttachment(erpName, fileName)
    if (!gone) {
      return reply.code(404).send({
        error: { code: 'not_found', message: 'No such attachment on this quotation' },
      })
    }
    return reply.send({ data: { removed: fileName } })
  })

  // ---- Who would this go to, before sending it -------------------------
  app.get('/:erpName/recipients', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    try {
      const r = await buildRecipients(erpName)
      return reply.send({ data: { ...r, provider: mailProvider() } })
    } catch (e: any) {
      return reply.code(404).send({
        error: { code: 'not_found', message: String(e?.message ?? e).slice(0, 250) },
      })
    }
  })

  app.post('/:erpName/send', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    try {
      const r = await performSend(erpName, (req.body ?? {}) as Record<string, any>)
      if (!r.ok) return reply.code(r.code).send(r.payload)
      return reply.send(r.payload)
    } catch (e: any) {
      req.log.error({ err: e, erpName }, 'quotation send failed')
      return reply.code(502).send({
        error: { code: 'send_failed', message: String(e?.message ?? e).slice(0, 400) },
      })
    }
  })

  // ---- Create -----------------------------------------------------------
  app.post('/', { preHandler: staff }, async (req, reply) => {
    const result = await performQuotation(req, (req.body ?? {}) as QuoteBody, { via: 'crm' })
    if (!result.ok) return reply.code(result.code).send(result.payload)
    return reply.code(201).send(result.payload)
  })

  // ---- Edit a draft ------------------------------------------------------
  // Our mirror holds what was asked for — the kVA, the discounts, the
  // specification — which ERPNext never stores. That is what the edit
  // screen reloads, so the form comes back as it was filled in rather
  // than reverse-engineered from item codes.
  app.get('/:erpName/edit', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    const r = await loadForEdit(erpName)
    if (!r.ok) return reply.code(r.code).send(r.payload)
    return reply.send(r.payload)
  })

  app.put('/:erpName', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    const result = await performQuotation(
      req, (req.body ?? {}) as QuoteBody, { via: 'crm', updating: erpName })
    if (!result.ok) return reply.code(result.code).send(result.payload)
    return reply.send(result.payload)
  })

  // ---- List from the mirror --------------------------------------------
  app.get('/', { preHandler: staff }, async (req, reply) => {
    const { orgId, product, mode } = (req.query ?? {}) as { orgId?: string; product?: string; mode?: string }
    // Each screen lists its own product line and mode. No parameters mean
    // GreenX sales, which is what every client that predates them expects.
    const line = product === 'GreenDrive' ? 'GreenDrive' : 'GreenX'
    const saleMode = mode === 'daas' ? 'daas' : 'sale'
    const { rows } = orgId
      ? await query(
          `select q.*, o.code as org_code, o.legal_name as org_name
             from quote_service.quotation_ref q
             left join quote_service.org o on o.id = q.org_id
            where q.org_id = $1 and q.product_line = $2 and q.sale_mode = $3
            order by q.created_at desc limit 200`, [orgId, line, saleMode])
      : await query(
          `select q.*, o.code as org_code, o.legal_name as org_name
             from quote_service.quotation_ref q
             left join quote_service.org o on o.id = q.org_id
            where q.product_line = $1 and q.sale_mode = $2
            order by q.created_at desc limit 200`, [line, saleMode])
    return reply.send({ data: await reconcileQuotations(rows) })
  })

  // ---- The authoritative document --------------------------------------
  app.get('/:erpName', { preHandler: staff }, async (req, reply) => {
    const { erpName } = req.params as { erpName: string }
    try {
      const doc = await fetchQuotation(erpName)
      return reply.send({ data: doc })
    } catch (e: any) {
      return reply.code(404).send({
        error: { code: 'not_found', message: String(e?.message ?? e).slice(0, 300) },
      })
    }
  })
}
