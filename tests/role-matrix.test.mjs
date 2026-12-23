// Signed-in role matrix simulation (2026-12-21).
// Actors: candidate A/B, provider own/other (BC/ON), BC desk, ON desk,
// QC (other) desk, BC desk viewer, stale province_admin (no code),
// platform admin. No live accounts: Supabase/Stripe/Resend are mocked
// with an in-memory PostgREST-ish store, so authorization + field
// projections run exactly as in production code paths.
// Run: node tests/role-matrix.test.mjs
import assert from "node:assert/strict";

process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role";
process.env.SUPABASE_ANON_KEY = "test-anon";
process.env.STRIPE_SECRET_KEY = "sk_test_simulation_only";
delete process.env.RESEND_API_KEY;
process.env.SITE_URL = "https://www.dronemapcanada.ca";

const U = (n) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const candA = { id: U(1), email: "canda@example.ca", email_confirmed_at: "2026-01-01" };
const candB = { id: U(2), email: "candb@example.ca", email_confirmed_at: "2026-01-01" };
const provBCu = { id: U(3), email: "provbc@example.ca", email_confirmed_at: "2026-01-01" };
const provONu = { id: U(4), email: "provon@example.ca", email_confirmed_at: "2026-01-01" };
const bcDesk = { id: U(5), email: "bcdesk@example.ca", email_confirmed_at: "2026-01-01" };
const onDesk = { id: U(6), email: "ondesk@example.ca", email_confirmed_at: "2026-01-01" };
const qcDesk = { id: U(7), email: "qcdesk@example.ca", email_confirmed_at: "2026-01-01" };
const bcViewer = { id: U(8), email: "bcviewer@example.ca", email_confirmed_at: "2026-01-01" };
const platform = { id: U(9), email: "admin@dronemapcanada.ca", email_confirmed_at: "2026-01-01" };
const staleDesk = { id: U(10), email: "stale@example.ca", email_confirmed_at: "2026-01-01" };
const unverU = { id: U(11), email: "unver@example.ca", email_confirmed_at: "2026-01-01" };
const ACTORS = [candA, candB, provBCu, provONu, bcDesk, onDesk, qcDesk,
  bcViewer, platform, staleDesk, unverU];
const P_BC = U(101), P_ON = U(102), P_UNVER = U(103), P_INVITED = U(104);
const B_BC = U(201), B_ON = U(202), B_BC2 = U(203);
const CONV_BC = U(301), CONV_ON = U(302), CONV_PEER = U(303);
const PILOT_BC = U(401), PILOT_ON = U(402), PILOT_UNVER = U(403);
const INQ_BC = U(411), INQ_ON = U(412);

function seed() {
  const prof = (u, role, code, name, accept) => ({
    id: u.id, email: u.email, display_name: name, phone: "250-555-0100",
    role, province_admin_code: code, accept_provider_messages: accept,
    created_at: "2026-12-01T00:00:00Z" });
  const provider = (id, user, name, city, province, extra = {}) => ({
    id, user_id: user?.id || null, invited_email: null, display_name: name,
    city, province, lat: 49.888, lng: -119.496, bio: "bio",
    years_experience: 5, verified: true, suspended: false, rating: 5,
    review_count: 1, avatar_url: null, credentials: ["Transport Canada Flight Reviewer"],
    languages: ["English"], service_area: city, service_areas: [],
    availability: [{ day: 1, start: "07:00", end: "19:00" }],
    pilot_certificate: "advanced_ops", roc_a_examiner: false,
    charge_taxes: true, tax_rates: [{ label: "GST", rate: 5 }],
    legal_name: `${name} Legal Ltd`, tax_number: `TAX-${province}-SECRET`,
    pilot_certificate_number: `CERT-${province}-SECRET`,
    pilot_certificate_path: `${id}/cert.pdf`,
    pilot_certificate_name: "cert.pdf",
    pilot_certificate_uploaded_at: "2026-12-01T00:00:00Z",
    tc_school_id: U(501), tc_school_name: "Secret School",
    drone_rental_enabled: true, drone_rental_type: "Mini",
    drone_rental_price_cents: 5000, drone_rental_unit: "flat_booking",
    drone_rental_notes: "rental notes", industry_since_year: 2015,
    reviewer_since_year: 2020, created_at: "2026-12-01T00:00:00Z", ...extra });
  const booking = (id, cand, prov, provUser, province) => ({
    id, service_id: U(601), service_title: "Advanced Flight Review",
    provider_id: prov, provider_user_id: provUser.id, provider_name: "Prov",
    candidate_id: cand.id, candidate_name: "Cand Fullname",
    candidate_email: cand.email, candidate_phone: "250-555-0199",
    notes: "candidate notes secret", province, city: "Kelowna",
    scheduled_date: "2026-12-10", scheduled_time: "10:00", duration_min: 90,
    subtotal_cents: 25000, tax_cents: 1250, tax_breakdown: [],
    platform_fee_cents: 1313, total_cents: 26250, status: "scheduled",
    paid_at: "2026-12-09T00:00:00Z", completed_at: null,
    candidate_confirmed: false, completion_result: null,
    tc_reference_number: "TC-SECRET", completion_notes: "completion secret",
    candidate_pilot_certificate_number: "CAND-CERT-SECRET",
    candidate_tc_account_number: "TC-ACCT-SECRET",
    dispute_reason: "dispute secret", location_address: "123 Secret St",
    location_notes: "location secret", supplier_name: "Supplier",
    supplier_city: "Kelowna", supplier_province: province,
    supplier_tax_number: "SUPPLIER-TAX-SECRET",
    completion_school_id: U(501), completion_school_name: "Secret School",
    stripe_checkout_session_id: "cs_secret", stripe_payment_intent_id: "pi_secret",
    stripe_charge_id: "ch_secret", dispute_resolution: null,
    created_at: "2026-12-09T00:00:00Z", updated_at: "2026-12-09T00:00:00Z" });
  return {
    profiles: [
      prof(candA, "candidate", null, "Cand A", false),
      prof(candB, "candidate", null, "Cand B", false),
      prof(provBCu, "provider", null, "Prov BC", true),
      prof(provONu, "provider", null, "Prov ON", false),
      prof(bcDesk, "province_admin", "BC", "BC Desk", false),
      prof(onDesk, "province_admin", "ON", "ON Desk", false),
      prof(qcDesk, "province_admin", "QC", "QC Desk", false),
      prof(bcViewer, "provider", "BC", "BC Viewer", true),
      prof(platform, "platform_admin", null, "Platform", false),
      prof(staleDesk, "province_admin", null, "Stale Desk", false),
      prof(unverU, "provider", null, "Unver Prov", false),
    ],
    provider_profiles: [
      provider(P_BC, provBCu, "Prov BC", "Kelowna", "BC"),
      provider(P_ON, provONu, "Prov ON", "Toronto", "ON"),
      provider(P_UNVER, unverU, "Unver Prov", "Vernon", "BC",
        { verified: false }),
      provider(P_INVITED, null, "Invited Prov", "Surrey", "BC",
        { invited_email: "invited@example.ca", verified: false }),
    ],
    services: [
      { id: U(601), provider_id: P_BC, provider_user_id: provBCu.id,
        provider_name: "Prov BC", title: "Advanced Flight Review",
        description: "", includes: [], service_type: "flight_review",
        offering_key: "adv-review", price_cents: 25000, price_unit: "flat",
        duration_min: 90, is_active: true, province: "BC", city: "Kelowna",
        lat: 49.888, lng: -119.496, image_url: null, tags: [], sort_order: 0,
        rating: 5, review_count: 1, bookings_count: 1,
        created_at: "2026-12-01T00:00:00Z" },
      { id: U(602), provider_id: P_ON, provider_user_id: provONu.id,
        provider_name: "Prov ON", title: "Advanced Flight Review",
        description: "", includes: [], service_type: "flight_review",
        offering_key: "adv-review", price_cents: 25000, price_unit: "flat",
        duration_min: 90, is_active: true, province: "ON", city: "Toronto",
        lat: 43.65, lng: -79.38, image_url: null, tags: [], sort_order: 0,
        rating: 5, review_count: 1, bookings_count: 1,
        created_at: "2026-12-01T00:00:00Z" },
    ],
    bookings: [
      booking(B_BC, candA, P_BC, provBCu, "BC"),
      booking(B_ON, candB, P_ON, provONu, "ON"),
      booking(B_BC2, candB, P_BC, provBCu, "BC"),
    ],
    payouts: [
      { id: U(701), booking_id: B_BC, provider_id: P_BC,
        provider_user_id: provBCu.id, provider_name: "Prov BC",
        province: "BC", province_code: "BC", gross_cents: 26250,
        provider_cents: 18375, admin_cents: 6563, platform_cents: 1312,
        amount_cents: 18375, status: "pending",
        provider_transfer_id: "tr_bc_secret", admin_transfer_id: "tr_adm_secret",
        created_at: "2026-12-09T00:00:00Z" },
      { id: U(702), booking_id: B_ON, provider_id: P_ON,
        provider_user_id: provONu.id, provider_name: "Prov ON",
        province: "ON", province_code: "ON", gross_cents: 26250,
        provider_cents: 18375, admin_cents: 6563, platform_cents: 1312,
        amount_cents: 18375, status: "pending",
        provider_transfer_id: "tr_on_secret", admin_transfer_id: null,
        created_at: "2026-12-09T00:00:00Z" },
    ],
    provinces: [
      { code: "BC", admin_user_id: bcDesk.id, admin_name: "BC Desk",
        admin_email: bcDesk.email, legal_name: "BC Desk Legal",
        tax_number: "DESK-TAX-BC-SECRET" },
      { code: "ON", admin_user_id: onDesk.id, admin_name: "ON Desk",
        admin_email: onDesk.email, legal_name: "ON Desk Legal",
        tax_number: "DESK-TAX-ON-SECRET" },
      { code: "QC", admin_user_id: qcDesk.id, admin_name: "QC Desk",
        admin_email: qcDesk.email, legal_name: null, tax_number: null },
    ],
    reviews: [
      { id: U(801), booking_id: B_BC, service_id: U(601), provider_id: P_BC,
        provider_user_id: provBCu.id, candidate_id: candA.id,
        candidate_name: "Cand Fullname", rating: 5, comment: "great",
        body: "great", photo_url: null, province: "BC", status: "approved",
        moderated_by: platform.id, moderated_at: "2026-12-10T00:00:00Z",
        created_at: "2026-12-10T00:00:00Z" },
      { id: U(802), booking_id: B_BC2, service_id: U(601), provider_id: P_BC,
        provider_user_id: provBCu.id, candidate_id: candB.id,
        candidate_name: "Cand Bee", rating: 4, comment: "pending bc",
        body: "pending bc", photo_url: null, province: "BC",
        status: "pending", moderated_by: null, moderated_at: null,
        created_at: "2026-12-10T00:00:00Z" },
      { id: U(803), booking_id: B_ON, service_id: U(602), provider_id: P_ON,
        provider_user_id: provONu.id, candidate_id: candB.id,
        candidate_name: "Cand Bee", rating: 4, comment: "pending on",
        body: "pending on", photo_url: null, province: "ON",
        status: "pending", moderated_by: null, moderated_at: null,
        created_at: "2026-12-10T00:00:00Z" },
    ],
    provider_locations: [
      { id: U(901), provider_id: P_BC, provider_user_id: provBCu.id,
        name: "BC Field", address: "123 Secret St", city: "Kelowna",
        province: "BC", postal_code: "V1Y0A1", lat: 49.88812, lng: -119.49612,
        notes: "gate code secret", public_precision: "area",
        is_default: true, sort_order: 0, created_at: "2026-12-01T00:00:00Z" },
      { id: U(902), provider_id: P_ON, provider_user_id: provONu.id,
        name: "ON Field", address: "456 Secret Ave", city: "Toronto",
        province: "ON", postal_code: "M1A1A1", lat: 43.6512, lng: -79.3812,
        notes: "on notes secret", public_precision: "area",
        is_default: true, sort_order: 0, created_at: "2026-12-01T00:00:00Z" },
      { id: U(903), provider_id: P_UNVER, provider_user_id: unverU.id,
        name: "Unver Field", address: "789 Secret Rd", city: "Vernon",
        province: "BC", postal_code: null, lat: 50.267, lng: -119.272,
        notes: "unver secret", public_precision: "exact",
        is_default: true, sort_order: 0, created_at: "2026-12-01T00:00:00Z" },
    ],
    pilot_profiles: [
      { id: PILOT_BC, user_id: provBCu.id, slug: "prov-bc-kelowna",
        display_name: "Pilot BC", business_name: "", city: "Kelowna",
        province: "BC", lat: 49.888, lng: -119.496, bio: "", photo_url: null,
        credentials: "", insurance_status: "", experience_years: 5,
        aircraft: "", languages: ["English"], availability_note: "",
        service_areas: [], verified: true, suspended: false,
        accept_inquiries: true, created_at: "2026-12-01T00:00:00Z" },
      { id: PILOT_ON, user_id: provONu.id, slug: "prov-on-toronto",
        display_name: "Pilot ON", business_name: "", city: "Toronto",
        province: "ON", lat: 43.65, lng: -79.38, bio: "", photo_url: null,
        credentials: "", insurance_status: "", experience_years: 5,
        aircraft: "", languages: ["English"], availability_note: "",
        service_areas: [], verified: true, suspended: false,
        accept_inquiries: true, created_at: "2026-12-01T00:00:00Z" },
      { id: PILOT_UNVER, user_id: candB.id, slug: "new-pilot-vernon",
        display_name: "New Pilot", business_name: "", city: "Vernon",
        province: "BC", lat: 50.267, lng: -119.272, bio: "", photo_url: null,
        credentials: "", insurance_status: "", experience_years: 1,
        aircraft: "", languages: ["English"], availability_note: "",
        service_areas: [], verified: false, suspended: false,
        accept_inquiries: true, created_at: "2026-12-01T00:00:00Z" },
    ],
    pilot_services: [
      { id: U(421), pilot_id: PILOT_BC, category_key: "thermal",
        title: "Thermal scan", description: "", photo_url: null,
        price_cents: 50000, price_unit: "flat", is_active: true, sort_order: 0 },
      { id: U(422), pilot_id: PILOT_ON, category_key: "mapping",
        title: "Mapping", description: "", photo_url: null,
        price_cents: 50000, price_unit: "flat", is_active: true, sort_order: 0 },
    ],
    pilot_inquiries: [
      { id: INQ_BC, pilot_id: PILOT_BC, requester_user_id: candA.id,
        requester_name: "Cand A", requester_email: "reqbc@example.ca",
        requester_phone: "250-555-0111", service_title: "Thermal scan",
        category_key: "thermal", location: "Kelowna", preferred_date: null,
        budget: "$500", message: "bc inquiry secret", status: "new",
        created_at: "2026-12-10T00:00:00Z" },
      { id: INQ_ON, pilot_id: PILOT_ON, requester_user_id: candB.id,
        requester_name: "Cand B", requester_email: "reqon@example.ca",
        requester_phone: "416-555-0111", service_title: "Mapping",
        category_key: "mapping", location: "Toronto", preferred_date: null,
        budget: "$500", message: "on inquiry secret", status: "new",
        created_at: "2026-12-10T00:00:00Z" },
    ],
    pilot_inquiry_views: [],
    message_conversations: [
      { id: CONV_BC, kind: "admin", provider_user_id: provBCu.id,
        province: "BC", created_by: provBCu.id,
        last_message_at: "2026-12-10T00:00:00Z" },
      { id: CONV_ON, kind: "admin", provider_user_id: provONu.id,
        province: "ON", created_by: provONu.id,
        last_message_at: "2026-12-10T00:00:00Z" },
      { id: CONV_PEER, kind: "provider", provider_user_id: bcViewer.id,
        province: "BC", created_by: provBCu.id,
        last_message_at: "2026-12-10T00:00:00Z" },
    ],
    messages: [
      { id: U(311), conversation_id: CONV_BC, sender_id: provBCu.id,
        sender_role: "provider", body: "bc admin thread secret",
        created_at: "2026-12-10T00:00:00Z" },
      { id: U(312), conversation_id: CONV_ON, sender_id: provONu.id,
        sender_role: "provider", body: "on admin thread secret",
        created_at: "2026-12-10T00:00:00Z" },
      { id: U(313), conversation_id: CONV_PEER, sender_id: provBCu.id,
        sender_role: "provider", body: "peer thread secret",
        created_at: "2026-12-10T00:00:00Z" },
    ],
    message_participants: [
      { conversation_id: CONV_BC, user_id: provBCu.id, role_label: "provider",
        last_read_at: null, archived_at: null, deleted_at: null },
      { conversation_id: CONV_ON, user_id: provONu.id, role_label: "provider",
        last_read_at: null, archived_at: null, deleted_at: null },
      { conversation_id: CONV_PEER, user_id: provBCu.id, role_label: "provider",
        last_read_at: null, archived_at: null, deleted_at: null },
      { conversation_id: CONV_PEER, user_id: bcViewer.id, role_label: "provider",
        last_read_at: null, archived_at: null, deleted_at: null },
    ],
    message_blocks: [],
    message_reports: [
      { id: U(321), conversation_id: CONV_BC, reporter_id: provBCu.id,
        reason: "bc report", created_at: new Date().toISOString() },
      { id: U(322), conversation_id: CONV_ON, reporter_id: provONu.id,
        reason: "on report", created_at: new Date().toISOString() },
    ],
    notifications: [],
    role_invites: [
      { id: U(1001), email: "newbc@example.ca", role: "provider",
        province: "BC", display_name: "New BC", company_name: null,
        provider_id: null, invited_by: bcDesk.id, claimed_at: null,
        claimed_by: null, token_hash: "hash1",
        expires_at: "2027-01-01T00:00:00Z", sent_at: "2026-12-10T00:00:00Z",
        resent_count: 0, created_at: "2026-12-10T00:00:00Z" },
      { id: U(1002), email: "newon@example.ca", role: "provider",
        province: "ON", display_name: "New ON", company_name: null,
        provider_id: null, invited_by: onDesk.id, claimed_at: null,
        claimed_by: null, token_hash: "hash2",
        expires_at: "2027-01-01T00:00:00Z", sent_at: "2026-12-10T00:00:00Z",
        resent_count: 0, created_at: "2026-12-10T00:00:00Z" },
      { id: U(1003), email: "candnull@example.ca", role: "candidate",
        province: null, display_name: "Cand Null", company_name: null,
        provider_id: null, invited_by: platform.id, claimed_at: null,
        claimed_by: null, token_hash: "hash3",
        expires_at: "2027-01-01T00:00:00Z", sent_at: "2026-12-10T00:00:00Z",
        resent_count: 0, created_at: "2026-12-10T00:00:00Z" },
      { id: U(1004), email: "admin@dronemapcanada.ca", role: "platform_admin",
        province: null, display_name: "Admin", company_name: null,
        provider_id: null, invited_by: platform.id, claimed_at: null,
        claimed_by: null, token_hash: "hash4",
        expires_at: "2027-01-01T00:00:00Z", sent_at: "2026-12-10T00:00:00Z",
        resent_count: 0, created_at: "2026-12-10T00:00:00Z" },
    ],
    provider_onboarding: [
      { user_id: candA.id, province: "BC", source: "onboarding",
        started_at: "2026-12-05T00:00:00Z", profile_created_at: null,
        alerted_at: null, created_alerted_at: null,
        availability_confirmed_at: null },
      { user_id: candB.id, province: "ON", source: "onboarding",
        started_at: "2026-12-05T00:00:00Z", profile_created_at: null,
        alerted_at: null, created_alerted_at: null,
        availability_confirmed_at: null },
    ],
    provider_payout_accounts: [
      { user_id: provBCu.id, stripe_account_id: "acct_bcsecret123",
        stripe_onboarding_complete: true, updated_at: "2026-12-01T00:00:00Z" },
      { user_id: bcDesk.id, stripe_account_id: "acct_desksecret9",
        stripe_onboarding_complete: true, updated_at: "2026-12-01T00:00:00Z" },
    ],
    admin_audit_log: [
      { id: U(1101), created_at: "2026-12-10T00:00:00Z",
        actor_user_id: bcDesk.id, actor_email: bcDesk.email,
        actor_role: "province_admin", province: "BC",
        action: "invite_provider", target: "newbc@example.ca",
        details: "New BC" },
      { id: U(1102), created_at: "2026-12-10T00:00:00Z",
        actor_user_id: onDesk.id, actor_email: onDesk.email,
        actor_role: "province_admin", province: "ON",
        action: "invite_provider", target: "newon@example.ca",
        details: "New ON" },
      { id: U(1103), created_at: "2026-12-10T00:00:00Z",
        actor_user_id: platform.id, actor_email: platform.email,
        actor_role: "platform_admin", province: null,
        action: "release_payouts", target: "all pending",
        details: "platform secret detail" },
    ],
    tc_schools: [
      { id: U(501), name: "Secret School", province: "BC",
        manager_email: "manager@school.example.ca",
        notify_email: "notify@school.example.ca", manager_user_id: bcDesk.id,
        active: true, notes: "school notes secret" },
    ],
    provider_schools: [{ provider_id: P_BC, tc_school_id: U(501) }],
    analytics_events: [
      { event: "page_view", route_bucket: "home", province: "BC",
        language: "en", created_at: new Date().toISOString() },
    ],
    email_outbox: [], email_suppressions: [], service_records: [],
  };
}

let DB = seed();
let seq = 5000;
const reset = () => { DB = seed(); };

function splitTop(s) {
  const out = []; let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
function matchCond(row, cond) {
  cond = cond.trim();
  if (cond.startsWith("and(") && cond.endsWith(")"))
    return splitTop(cond.slice(4, -1)).every((c) => matchCond(row, c));
  if (cond.startsWith("or(") && cond.endsWith(")"))
    return splitTop(cond.slice(3, -1)).some((c) => matchCond(row, c));
  const m = cond.match(/^([a-z_]+)\.(not\.is|is|eq|neq|in|gte|lte|gt|lt|like|ilike)\.(.*)$/s);
  if (!m) return true;
  const [, col, op, raw] = m;
  const val = row[col];
  if (op === "is") return raw === "null" ? val == null : String(val) === raw;
  if (op === "not.is") return raw === "null" ? val != null : String(val) !== raw;
  if (op === "in") {
    const list = raw.replace(/^\(|\)$/g, "").split(",")
      .map((x) => decodeURIComponent(x.trim()));
    return list.includes(String(val));
  }
  const want = decodeURIComponent(raw);
  if (op === "eq") return String(val ?? "") === want;
  if (op === "neq") return String(val ?? "") !== want;
  if (op === "gte") return String(val ?? "") >= want;
  if (op === "lte") return String(val ?? "") <= want;
  if (op === "gt") return String(val ?? "") > want;
  if (op === "lt") return String(val ?? "") < want;
  if (op === "like" || op === "ilike") {
    const re = new RegExp("^" + want.replace(/[%*]/g, ".*") + "$",
      op === "ilike" ? "i" : "");
    return re.test(String(val ?? ""));
  }
  return true;
}
function applyFilters(rows, params) {
  let out = rows;
  for (const [k, v] of params.entries()) {
    if (["select", "order", "limit", "offset", "on_conflict"].includes(k))
      continue;
    if (k === "or") out = out.filter((r) => matchCond(r, `or(${v.replace(/^\(|\)$/g, "")})`));
    else if (k === "and") out = out.filter((r) => matchCond(r, `and(${v.replace(/^\(|\)$/g, "")})`));
    else out = out.filter((r) => matchCond(r, `${k}.${v}`));
  }
  return out;
}
function project(rows, params) {
  const sel = params.get("select");
  let out = rows.map((r) => ({ ...r }));
  if (sel && sel !== "*") {
    const cols = sel.split(",").map((c) => c.trim()).filter(Boolean);
    out = out.map((r) => Object.fromEntries(
      cols.filter((c) => c in r).map((c) => [c, r[c]])));
  }
  const offset = Number(params.get("offset") || 0);
  const limit = params.get("limit") ? Number(params.get("limit")) : null;
  if (offset) out = out.slice(offset);
  if (limit != null) out = out.slice(0, limit);
  return out;
}

global.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  const method = opts.method || "GET";
  const reply = (body, status = 200) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => body,
    text: async () => typeof body === "string" ? body : JSON.stringify(body),
  });
  if (u.pathname === "/auth/v1/user") {
    const token = (opts.headers?.Authorization || "").replace(/^Bearer\s+/i, "");
    const actor = ACTORS.find((a) => a.id === token);
    return actor ? reply({ ...actor, user_metadata: {} }) : reply({}, 401);
  }
  if (u.pathname.startsWith("/auth/v1/admin/users/")) return reply({});
  if (u.pathname.includes("/storage/v1/object/sign/"))
    return reply({ signedURL: "/object/sign/provider-certificates/x?token=t" });
  if (u.pathname.includes("/storage/v1/")) return reply({});
  if (u.hostname === "api.resend.com") return reply({ id: "email_1" });
  if (u.hostname === "api.stripe.com") return reply({ id: "acct_mock" });
  const m = u.pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
  if (!m) return reply({}, 404);
  const table = m[1];
  DB[table] ||= [];
  const params = u.searchParams;
  const body = opts.body ? JSON.parse(opts.body) : null;
  const prefer = opts.headers?.Prefer || "";
  if (method === "GET")
    return reply(project(applyFilters(DB[table], params), params));
  if (method === "POST") {
    const rowsIn = Array.isArray(body) ? body : [body];
    const conflict = params.get("on_conflict")?.split(",").map((x) => x.trim());
    const inserted = [];
    for (const rowIn of rowsIn) {
      const row = { ...rowIn };
      if (conflict?.length) {
        const existing = DB[table].find((r) =>
          conflict.every((c) => String(r[c] ?? "") === String(row[c] ?? "")));
        if (existing) {
          if (prefer.includes("merge-duplicates")) Object.assign(existing, row);
          inserted.push(existing);
          continue;
        }
      }
      if (!row.id && table !== "message_participants" &&
          table !== "provider_schools" && table !== "pilot_inquiry_views")
        row.id = U(seq++);
      row.created_at ||= new Date().toISOString();
      DB[table].push(row);
      inserted.push(row);
    }
    return reply(prefer.includes("return=representation")
      ? project(inserted, params) : [], 201);
  }
  if (method === "PATCH") {
    const rows = applyFilters(DB[table], params);
    for (const r of rows) Object.assign(r, body);
    return reply(prefer.includes("return=representation")
      ? project(rows, params) : []);
  }
  if (method === "DELETE") {
    const rows = applyFilters(DB[table], params);
    DB[table] = DB[table].filter((r) => !rows.includes(r));
    return reply(prefer.includes("return=representation")
      ? project(rows, params) : []);
  }
  return reply({}, 405);
};

const { handlePrivacy } = await import("../api/_privacy.js");
const { myBookings } = await import("../api/_bookings.js");
const { handleMessages } = await import("../api/_messages.js");
const { handlePilots } = await import("../api/_pilots.js");
const { handleLocations } = await import("../api/_locations.js");
const { handleRentals } = await import("../api/_rentals.js");
const { listReviews } = await import("../api/_reviews.js");
const { handleAudit } = await import("../api/_audit.js");
const { onboardingScope, listProviderOnboarding } =
  await import("../api/_onboarding.js");
const { handleReferrals } = await import("../api/_referrals.js");
const claimHandler = (await import("../api/claim-provider.js")).default;
const photoHandler = (await import("../api/provider-photo.js")).default;
const inviteHandler = (await import("../api/invite.js")).default;
const connectHandler = (await import("../api/connect-onboarding.js")).default;
const completeHandler = (await import("../api/complete-booking.js")).default;
const releaseHandler = (await import("../api/release-payout.js")).default;
const { handleAnalytics } = await import("../api/_analytics.js");

const res = () => ({
  statusCode: 200, payload: null,
  status(c) { this.statusCode = c; return this; },
  json(p) { this.payload = p; return this; },
});
const req = (actor, body) => ({
  method: "POST", body, query: {},
  headers: actor ? { authorization: `Bearer ${actor.id}` } : {},
});
async function call(fn, actor, body, withUser = false) {
  const r = res();
  if (withUser) await fn(req(actor, body), r, actor);
  else await fn(req(actor, body), r);
  return r;
}
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };
const noSecrets = (payload, secrets) => {
  const s = JSON.stringify(payload);
  for (const secret of secrets)
    assert.equal(s.includes(secret), false, `leaked ${secret}`);
};

// ---- Public catalogue: verified only, no private fields ----
reset();
let r = await call(claimHandler, null, { action: "public_catalog" });
check("public catalogue verified-only, no tax/cert/school/invited fields", () => {
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.payload.providers.map((p) => p.id).sort(), [P_BC, P_ON].sort());
  noSecrets(r.payload, ["TAX-BC-SECRET", "CERT-BC-SECRET", "Secret School",
    "invited@example.ca", "Legal Ltd"]);
});

// ---- Privacy module: own vs other ----
reset();
r = await call(handlePrivacy, candA, { action: "priv_me" }, true);
check("candidate priv_me: own profile, no provider", () => {
  assert.equal(r.payload.profile.email, candA.email);
  assert.equal(r.payload.provider, null);
});
r = await call(handlePrivacy, provBCu, { action: "priv_me" }, true);
check("provider priv_me: own profile, no tax/cert-number/invited fields", () => {
  assert.equal(r.payload.provider.id, P_BC);
  noSecrets(r.payload, ["TAX-BC-SECRET", "CERT-BC-SECRET", "invited@example.ca"]);
});
r = await call(handlePrivacy, candB,
  { action: "priv_provider_update", provider_id: P_BC, patch: { display_name: "Hijack" } }, true);
check("candidate/other cannot update provider profile", () =>
  assert.equal(r.statusCode, 403));
r = await call(handlePrivacy, provONu,
  { action: "priv_service_save", provider_id: P_BC, offering_key: "adv-review",
    price_cents: 100, duration_min: 60 }, true);
check("other provider cannot save services on BC profile", () =>
  assert.equal(r.statusCode, 403));
r = await call(handlePrivacy, bcDesk,
  { action: "priv_admin_provider_action", provider_id: P_BC, operation: "suspend" }, true);
check("BC desk cannot verify/suspend/delete providers (platform only)", () =>
  assert.equal(r.statusCode, 403));
r = await call(handlePrivacy, bcDesk,
  { action: "priv_admin_provider_certificate_update", provider_id: P_BC,
    pilot_certificate: "level_1_complex" }, true);
check("BC desk cannot correct provider Pilot Certificate (platform only)", () => {
  assert.equal(r.statusCode, 403);
  assert.equal(DB.provider_profiles.find((x) => x.id === P_BC).pilot_certificate,
    "advanced_ops");
});
r = await call(handlePrivacy, platform,
  { action: "priv_admin_provider_certificate_update", provider_id: P_BC,
    pilot_certificate: "level_1_complex" }, true);
check("platform admin corrects provider Pilot Certificate + credentials + audit", () => {
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  const row = DB.provider_profiles.find((x) => x.id === P_BC);
  assert.equal(row.pilot_certificate, "level_1_complex");
  assert.ok(row.credentials.includes(
    "Level 1 Complex with Flight Reviewer Rating"));
  assert.equal(row.display_name, "Prov BC");
  assert.ok(DB.admin_audit_log.some((x) =>
    x.action === "provider_certificate_update" &&
    x.details === "advanced_ops -> level_1_complex"));
});
r = await call(handlePrivacy, bcDesk,
  { action: "priv_review_moderate", review_id: U(802), status: "approved" }, true);
check("BC desk cannot moderate reviews (platform only)", () =>
  assert.equal(r.statusCode, 403));

// ---- Bookings matrix ----
async function bookingsFor(actor) {
  reset();
  const rr = await call(myBookings, actor, { action: "my_bookings" });
  assert.equal(rr.statusCode, 200, JSON.stringify(rr.payload));
  return rr.payload;
}
let b = await bookingsFor(candA);
check("candidate A: own booking + contact, no school/stripe/payouts", () => {
  assert.deepEqual(b.bookings.map((x) => x.id), [B_BC]);
  assert.equal(b.bookings[0].candidate_email, candA.email);
  noSecrets(b, ["Secret School", "cs_secret", "tr_bc_secret"]);
  assert.deepEqual(b.payouts, []);
});
b = await bookingsFor(candB);
check("candidate B: only own bookings, never candidate A's", () => {
  assert.deepEqual(b.bookings.map((x) => x.id).sort(), [B_ON, B_BC2].sort());
  noSecrets(b, [candA.email]);
});
b = await bookingsFor(provBCu);
check("provider BC: assigned bookings + contact + submitted-under school, no ON", () => {
  assert.deepEqual(b.bookings.map((x) => x.id).sort(), [B_BC, B_BC2].sort());
  assert.equal(b.bookings[0].candidate_phone, "250-555-0199");
  assert.equal(b.bookings[0].completion_school_name, "Secret School");
  assert.equal("completion_school_id" in b.bookings[0], false);
  noSecrets(b, ["tr_bc_secret", B_ON]);
  assert.equal(b.payouts.length, 1);
});
b = await bookingsFor(bcDesk);
check("BC desk: BC bookings + submitted-under school, contact/notes/cert stripped", () => {
  assert.deepEqual(b.bookings.map((x) => x.id).sort(), [B_BC, B_BC2].sort());
  assert.equal(b.bookings[0].completion_school_name, "Secret School");
  assert.equal("completion_school_id" in b.bookings[0], false);
  noSecrets(b, [candA.email, "250-555-0199", "candidate notes secret",
    "CAND-CERT-SECRET", "dispute secret", "SUPPLIER-TAX-SECRET",
    "cs_secret", "tr_bc_secret", B_ON]);
  assert.equal(b.payouts.length, 1);
});
b = await bookingsFor(onDesk);
check("ON desk: ON booking only, stripped", () => {
  assert.deepEqual(b.bookings.map((x) => x.id), [B_ON]);
  noSecrets(b, [candB.email, B_BC]);
});
b = await bookingsFor(qcDesk);
check("other (QC) desk: no BC/ON bookings or payouts", () => {
  assert.deepEqual(b.bookings, []);
  assert.deepEqual(b.payouts, []);
});
b = await bookingsFor(platform);
check("platform admin: all bookings + private/school/stripe fields", () => {
  assert.equal(b.bookings.length, 3);
  assert.equal(JSON.stringify(b).includes("Secret School"), true);
  assert.equal(b.payouts.length, 2);
});

// ---- Tax + certificate privacy ----
reset();
r = await call(claimHandler, provONu, { action: "provider_tax_get", provider_id: P_BC });
check("other provider cannot read BC tax number", () => assert.equal(r.statusCode, 403));
r = await call(claimHandler, bcDesk, { action: "provider_tax_get", provider_id: P_BC });
check("BC desk cannot read provider tax number", () => assert.equal(r.statusCode, 403));
r = await call(claimHandler, provBCu, { action: "provider_tax_get", provider_id: P_BC });
check("provider reads own tax number", () =>
  assert.equal(r.payload.tax_number, "TAX-BC-SECRET"));
r = await call(claimHandler, bcViewer, { action: "desk_tax_get", province: "BC" });
check("BC desk viewer cannot read desk tax number", () => assert.equal(r.statusCode, 403));
r = await call(claimHandler, bcViewer,
  { action: "desk_tax_update", province: "BC", legal_name: "X", tax_number: "HACK" });
check("BC desk viewer cannot overwrite desk tax profile", () => {
  assert.equal(r.statusCode, 403);
  assert.equal(DB.provinces[0].tax_number, "DESK-TAX-BC-SECRET");
});
r = await call(claimHandler, onDesk, { action: "desk_tax_get", province: "BC" });
check("ON desk cannot read BC desk tax number", () => assert.equal(r.statusCode, 403));
r = await call(claimHandler, bcDesk, { action: "desk_tax_get", province: "BC" });
check("BC desk identity reads own desk tax profile", () =>
  assert.equal(r.payload.tax_number, "DESK-TAX-BC-SECRET"));
r = await call(photoHandler, bcDesk, { action: "cert_admin_list" });
check("desk cannot list certificates (platform only)", () =>
  assert.equal(r.statusCode, 403));
r = await call(photoHandler, provONu, { action: "cert_view", provider_id: P_BC });
check("other provider cert_view never returns BC certificate", () =>
  noSecrets(r.payload, ["CERT-BC-SECRET"]));
r = await call(photoHandler, provBCu, { action: "cert_get" });
check("provider reads own certificate number", () =>
  assert.equal(r.payload.certificate.certificate_number, "CERT-BC-SECRET"));

// ---- Locations + rentals ----
reset();
r = await call(handleLocations, null, { action: "loc_public", provider_id: P_BC }, true);
check("public location: area precision, no address/notes/exact pin", () => {
  assert.equal(r.payload.locations[0].address, "");
  noSecrets(r.payload, ["123 Secret St", "gate code secret", "49.88812"]);
});
r = await call(handleLocations, null, { action: "loc_public", provider_id: P_UNVER }, true);
check("public location: unverified provider leaks nothing", () =>
  assert.deepEqual(r.payload.locations, []));
r = await call(handleLocations, provONu, { action: "loc_mine", provider_id: P_BC }, true);
check("other provider cannot list BC locations (full)", () =>
  assert.equal(r.statusCode, 404));
r = await call(handleLocations, bcDesk, { action: "loc_admin_list" }, true);
check("BC desk admin locations: BC full only, no ON", () => {
  assert.equal(r.payload.locations.length, 2); // BC verified + unverified BC
  noSecrets(r.payload, ["456 Secret Ave", "on notes secret"]);
});
r = await call(handleLocations, candA, { action: "loc_admin_list" }, true);
check("candidate cannot use location admin list", () => assert.equal(r.statusCode, 403));
r = await call(handleRentals, bcDesk, { action: "rent_admin_list" }, true);
check("BC desk rentals: BC only", () => {
  assert.deepEqual(r.payload.rentals.map((x) => x.providerId).sort(),
    [P_BC, P_UNVER, P_INVITED].sort());
  noSecrets(r.payload, [P_ON]);
});
r = await call(handleRentals, candA, { action: "rent_admin_list" }, true);
check("candidate cannot use rental admin list", () => assert.equal(r.statusCode, 403));

// ---- Hire a Pilot ----
reset();
r = await call(handlePilots, null, { action: "pilot_public" }, true);
check("pilot public: verified only, no contact fields", () => {
  assert.deepEqual(r.payload.pilots.map((p) => p.id).sort(),
    [PILOT_BC, PILOT_ON].sort());
  noSecrets(r.payload, ["reqbc@example.ca", provBCu.email]);
});
r = await call(handlePilots, bcDesk, { action: "pilot_admin_list" }, true);
check("BC desk pilot list: BC pilots + inquiry contact, no ON", () => {
  assert.deepEqual(r.payload.pilots.map((p) => p.id).sort(),
    [PILOT_BC, PILOT_UNVER].sort());
  noSecrets(r.payload, ["reqon@example.ca", "on inquiry secret"]);
});
r = await call(handlePilots, candA, { action: "pilot_admin_list" }, true);
check("candidate cannot use pilot admin list", () => assert.equal(r.statusCode, 403));
r = await call(handlePilots, bcDesk,
  { action: "pilot_admin_moderate", pilot_id: PILOT_BC, verified: false }, true);
check("desk cannot moderate pilots (platform only)", () =>
  assert.equal(r.statusCode, 403));
r = await call(handlePilots, bcDesk,
  { action: "pilot_inquiry_status", inquiry_id: INQ_BC, status: "closed" }, true);
check("desk cannot change pilot inquiry status", () => assert.equal(r.statusCode, 403));
r = await call(handlePilots, onDesk,
  { action: "pilot_inquiry_view", inquiry_id: INQ_BC, view: "archive" }, true);
check("ON desk cannot archive-view BC pilot inquiry", () =>
  assert.equal(r.statusCode, 403));
r = await call(handlePilots, provBCu, { action: "pilot_mine" }, true);
check("pilot own inquiries include requester contact", () => {
  assert.equal(r.payload.inquiries[0].requester_email, "reqbc@example.ca");
});

// ---- Messages ----
reset();
r = await call(handleMessages, candA, { action: "msg_list" }, true);
check("candidate message list: no admin threads", () =>
  noSecrets(r.payload, ["bc admin thread secret", "on admin thread secret"]));
r = await call(handleMessages, bcDesk, { action: "msg_list" }, true);
check("BC desk message list: BC admin thread only", () => {
  noSecrets(r.payload, ["on admin thread secret"]);
  assert.equal(JSON.stringify(r.payload).includes("bc admin thread"), true);
});
r = await call(handleMessages, bcDesk,
  { action: "msg_thread", conversation_id: CONV_ON }, true);
check("BC desk cannot open ON admin thread", () => assert.equal(r.statusCode, 404));
r = await call(handleMessages, candB,
  { action: "msg_thread", conversation_id: CONV_PEER }, true);
check("non-participant cannot open peer thread", () => assert.equal(r.statusCode, 404));
r = await call(handleMessages, candA, { action: "msg_directory" }, true);
check("candidate cannot use provider directory", () => assert.equal(r.statusCode, 403));
r = await call(handleMessages, provBCu, { action: "msg_directory" }, true);
check("provider directory excludes opted-out providers", () =>
  noSecrets(r.payload, [provONu.id]));
r = await call(handleMessages, bcDesk, { action: "msg_directory" }, true);
check("BC desk directory: BC providers only", () =>
  noSecrets(r.payload, [provONu.id]));
r = await call(handleMessages, bcDesk,
  { action: "msg_message_provider", user_id: provONu.id, body: "hi" }, true);
check("BC desk cannot peer-message ON provider", () => assert.equal(r.statusCode, 403));
r = await call(handleMessages, onDesk,
  { action: "msg_message_provider", user_id: provONu.id, body: "hi" }, true);
check("ON desk peer message respects provider opt-out", () =>
  assert.equal(r.statusCode, 403));
const convCount = DB.message_conversations.length;
r = await call(handleMessages, bcDesk,
  { action: "msg_admin_message_provider", user_id: provONu.id, body: "hi" }, true);
check("BC desk admin-message to ON provider denied, no thread created", () => {
  assert.equal(r.statusCode, 403);
  assert.equal(DB.message_conversations.length, convCount);
});
r = await call(handleMessages, bcDesk, { action: "msg_reports" }, true);
check("BC desk reports: BC only", () => {
  assert.equal(r.payload.reports.length, 1);
  assert.equal(r.payload.reports[0].province, "BC");
});
r = await call(handleMessages, bcDesk, { action: "msg_notifications" }, true);
check("BC desk bell report count is province-scoped", () =>
  noSecrets(r.payload, ["2 reports"]));

// ---- Reviews ----
reset();
r = await call(listReviews, null, { action: "list_reviews" }, true);
check("guest reviews: approved only, short name", () => {
  assert.equal(r.payload.reviews.length, 1);
  assert.equal(r.payload.reviews[0].candidate_name, "Cand F.");
});
r = await call(listReviews, bcDesk, { action: "list_reviews" }, true);
check("BC desk reviews: pending BC, no pending ON, no candidate ids", () => {
  noSecrets(r.payload, ["pending on", candA.id, candB.id]);
  assert.equal(JSON.stringify(r.payload).includes("pending bc"), true);
});
r = await call(claimHandler, bcDesk, { action: "delete_review", review_id: U(802) });
check("desk cannot delete reviews (platform only)", () =>
  assert.equal(r.statusCode, 403));

// ---- Onboarding / accounts / invites lists ----
reset();
assert.equal(await onboardingScope(candA), null);
check("candidate has no onboarding scope", () => assert.ok(true));
let scope = await onboardingScope(bcDesk);
let list = await listProviderOnboarding(scope);
check("BC desk onboarding: BC rows, tax masked, no cert number", () => {
  const s = JSON.stringify(list);
  assert.equal(s.includes("unver@example.ca"), true);
  noSecrets(list, ["TAX-BC-SECRET", "CERT-BC-SECRET", "provon@example.ca",
    "newon@example.ca"]);
});
scope = await onboardingScope(staleDesk);
check("stale province_admin (no code) has no onboarding scope", () =>
  assert.equal(scope, null));
r = await call(claimHandler, bcDesk, { action: "admin_list_accounts" });
check("BC desk accounts: BC candidate/provider only", () => {
  const emails = r.payload.accounts.map((a) => a.email);
  assert.equal(emails.includes(candA.email), true);
  noSecrets(r.payload, [candB.email, platform.email, onDesk.email]);
});
r = await call(claimHandler, bcDesk,
  { action: "admin_set_account_type", user_id: candB.id, role: "provider" });
check("BC desk cannot retype ON account", () => assert.equal(r.statusCode, 403));
r = await call(claimHandler, bcDesk,
  { action: "admin_set_account_type", user_id: candA.id, role: "platform_admin" });
check("BC desk cannot grant platform admin", () => assert.equal(r.statusCode, 403));
r = await call(handleReferrals, bcDesk, { action: "admin_invites_list" }, true);
check("BC desk invites list: BC only, no ON/platform invites", () => {
  noSecrets(r.payload, ["newon@example.ca", "candnull@example.ca"]);
  assert.equal(JSON.stringify(r.payload).includes("newbc@example.ca"), true);
});
r = await call(handleReferrals, candA, { action: "my_referrals" }, true);
check("candidate cannot use provider referrals", () => assert.equal(r.statusCode, 403));

// ---- Invite endpoint scope ----
reset();
r = await call(inviteHandler, bcViewer,
  { email: "x@example.ca", name: "X", role: "provider", province: "BC" });
check("desk viewer cannot invite (desk identity only)", () =>
  assert.equal(r.statusCode, 403));
r = await call(inviteHandler, bcDesk,
  { email: "x@example.ca", name: "X", role: "provider", province: "ON" });
check("BC desk cannot invite for ON", () => assert.equal(r.statusCode, 403));
r = await call(inviteHandler, bcDesk,
  { email: "x@example.ca", name: "X", role: "platform_admin" });
check("BC desk cannot invite platform admin", () => assert.equal(r.statusCode, 403));
r = await call(inviteHandler, bcDesk,
  { action: "resend_invite", email: "newbc@example.ca" });
check("BC desk can resend own-province invite", () => assert.equal(r.statusCode, 200));
r = await call(inviteHandler, bcDesk,
  { action: "resend_invite", email: "newon@example.ca" });
check("BC desk cannot resend ON invite", () => assert.equal(r.statusCode, 403));
r = await call(inviteHandler, bcDesk,
  { action: "copy_invite_link", email: "candnull@example.ca" });
check("BC desk cannot copy province-less platform invite link", () =>
  assert.equal(r.statusCode, 403));
r = await call(inviteHandler, bcDesk,
  { action: "list_province_admins", email: "x@example.ca" });
check("BC desk cannot use platform invite actions", () =>
  assert.equal(r.statusCode, 403));

// ---- Audit / schools / stripe status / analytics ----
reset();
r = await call(handleAudit, bcDesk, { action: "admin_audit_list" }, true);
check("BC desk audit: BC entries only, no ON/null-province platform entries", () => {
  noSecrets(r.payload, ["newon@example.ca", "platform secret detail"]);
});
r = await call(handleAudit, staleDesk, { action: "admin_audit_list" }, true);
check("stale province_admin (no code) cannot list audit log", () =>
  assert.equal(r.statusCode, 403));
r = await call(handleAudit, candA, { action: "admin_audit_list" }, true);
check("candidate cannot list audit log", () => assert.equal(r.statusCode, 403));
r = await call(claimHandler, bcDesk, { action: "list_schools" });
check("desk cannot list flight schools (platform only)", () =>
  assert.equal(r.statusCode, 403));
r = await call(claimHandler, provBCu, { action: "my_schools" });
check("provider my_schools: own name/province/active/default only, no manager/notify/notes", () => {
  assert.deepEqual(Object.keys(r.payload.schools[0]).sort(),
    ["active", "id", "is_province_default", "name", "province"]);
  assert.equal(r.payload.schools[0].name, "Secret School");
  assert.equal(r.payload.schools[0].active, true);
  noSecrets(r.payload, ["manager@school.example.ca",
    "notify@school.example.ca", "school notes secret"]);
});
r = await call(claimHandler, bcDesk, { action: "admin_stripe_status" });
check("desk cannot use platform Stripe status", () => assert.equal(r.statusCode, 403));
r = await call(claimHandler, platform, { action: "admin_stripe_status" });
check("platform Stripe status masks account ids to tail", () =>
  noSecrets(r.payload, ["acct_bcsecret123"]));
r = await call(handleAnalytics, bcDesk, { action: "admin_analytics_funnel" });
check("desk cannot use platform analytics", () => assert.equal(r.statusCode, 403));

// ---- Money / booking actions ----
reset();
r = await call(connectHandler, candA, {});
check("candidate cannot mint Connect payout account", () =>
  assert.equal(r.statusCode, 403));
r = await call(connectHandler, bcDesk, { action: "admin_unlink", email: provBCu.email });
check("desk cannot admin-unlink Stripe (platform only)", () =>
  assert.equal(r.statusCode, 403));
r = await call(releaseHandler, bcDesk, { payout_id: U(701) });
check("desk cannot release payouts (platform/cron only)", () =>
  assert.equal(r.statusCode, 403));
r = await call(completeHandler, candA, { action: "complete", booking_id: B_BC });
check("candidate cannot complete booking", () => assert.equal(r.statusCode, 403));
r = await call(completeHandler, provONu, { action: "complete", booking_id: B_BC });
check("other provider cannot complete BC booking", () => assert.equal(r.statusCode, 403));
r = await call(completeHandler, bcDesk, { action: "complete", booking_id: B_BC });
check("desk cannot complete booking on behalf", () => assert.equal(r.statusCode, 403));
r = await call(completeHandler, candB,
  { action: "dispute", booking_id: B_BC, reason: "not mine" });
check("candidate B cannot dispute candidate A's booking", () =>
  assert.equal(r.statusCode, 403));
r = await call(claimHandler, bcDesk, { action: "admin_clear_bookings", booking_id: B_BC });
check("desk cannot clear bookings (platform only)", () =>
  assert.equal(r.statusCode, 403));
r = await call(claimHandler, bcDesk,
  { action: "admin_remove_account", user_id: candB.id, confirm_email: candB.email });
check("BC desk cannot remove ON account", () => assert.equal(r.statusCode, 403));

// ---- Claim: invited profile only by matching email ----
reset();
r = await call(claimHandler, candB, {});
check("candidate B cannot claim profile invited to another email", () => {
  assert.equal(r.payload.claimed, false);
  assert.equal(DB.provider_profiles.find((p) => p.id === P_INVITED).user_id, null);
});

console.log(`\n${passed} role-matrix checks passed`);
