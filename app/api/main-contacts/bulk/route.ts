import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { normalizePhone } from "@/lib/normalizePhone";

export const runtime = "nodejs";

interface CleanedRow {
  email: string;
  name: string | null;
  company: string | null;
  designation: string | null;
  phone: string | null;
  city: string | null;
  sector: string[];
  tags: string[];
  source: string[];
  assigned_to: string[];
  optin_status: string;
  remarks: string | null;
  location: string | null;
  // created_date is intentionally OMITTED from upsert payload so that:
  //   - For NEW rows: the DB DEFAULT CURRENT_DATE kicks in.
  //   - For EXISTING rows: upsert only updates the columns above, leaving
  //     created_date untouched (preserves the original creation date).
}

function normalizeArray(val: unknown): string[] {
  if (!Array.isArray(val)) {
    if (typeof val === "string" && val.trim()) return val.split(/[,;]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of val) {
    if (typeof t !== "string") continue;
    const tag = t.trim().toLowerCase();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function normalizeOptinStatus(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/[-_\s]+/g, " ");
  if (s === "hard bounced" || s === "hardbounced" || s === "hb" || s === "bounced") return "Hard Bounced";
  if (s === "unsubscribed" || s === "unsub" || s === "opted out") return "Unsubscribed";
  return "Subscribed";
}

export async function POST(req: NextRequest) {
  const body = await req.json();
  const { rows } = body;
  if (!Array.isArray(rows) || rows.length === 0) return NextResponse.json({ error: "rows array is required" }, { status: 400 });
  if (rows.length > 500) return NextResponse.json({ error: "Maximum 500 rows per upload" }, { status: 400 });

  const cleanedRows: CleanedRow[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Record<string, unknown>;
    if (!r?.email) return NextResponse.json({ error: `Row ${i + 1} is missing required field: email` }, { status: 400 });
    cleanedRows.push({
      email: String(r.email).trim().toLowerCase(),
      name: r.name ? String(r.name).trim() : null,
      company: r.company ? String(r.company).trim() : null,
      designation: r.designation ? String(r.designation).trim() : null,
      // Defensive: expand scientific notation from Excel exports
      // (e.g. "9.71529E+11" → "971529000000"). The CSV upload modal
      // already does this client-side, but we repeat it here so any
      // programmatic API caller gets the same treatment.
      phone: normalizePhone(r.phone),
      city: r.city ? String(r.city).trim() : null,
      sector: normalizeArray(r.sector),
      tags: normalizeArray(r.tags),
      source: normalizeArray(r.source),
      assigned_to: normalizeArray(r.assigned_to),
      optin_status: normalizeOptinStatus(r.optin_status ? String(r.optin_status).trim() : "Subscribed"),
      remarks: r.remarks ? String(r.remarks).trim() : null,
      location: r.location ? String(r.location).trim() : null,
    });
  }

  // Step 1: De-duplicate intra-CSV by email (case-insensitive, "later row
  // wins" — same semantics as the contacts bulk upload).
  //
  // Postgres aborts the whole statement with
  //   "ON CONFLICT DO UPDATE command cannot affect row a second time"
  // when a single INSERT ... ON CONFLICT DO UPDATE mentions the same key
  // twice, so duplicated emails inside one upload MUST be collapsed before
  // the upsert. Email is lowercased/trimmed during cleaning, so "X@Y.com"
  // and "x@y.com" on two lines collapse too.
  const byEmail = new Map<string, CleanedRow>();
  let intraCsvDuplicates = 0;
  const skippedRows: Array<{ email: string; reason: string }> = [];
  for (const row of cleanedRows) {
    if (byEmail.has(row.email)) {
      intraCsvDuplicates++;
      skippedRows.push({ email: row.email, reason: "duplicate email in CSV — later row wins" });
    }
    byEmail.set(row.email, row);
  }
  const uniqueRows = Array.from(byEmail.values());

  // Step 2: Fetch which emails already exist so the response can report
  // inserted vs updated separately (informational only — the upsert below
  // remains the write of record). Email is the primary key, so one .in(...)
  // batch of ≤200 emails returns ≤200 rows — far below PostgREST's 1000-row
  // cap — and needs no pagination.
  const existingEmails = new Set<string>();
  const EMAIL_BATCH = 200;
  const emailList = Array.from(byEmail.keys());
  for (let b = 0; b < emailList.length; b += EMAIL_BATCH) {
    const batch = emailList.slice(b, b + EMAIL_BATCH);
    const { data: existing, error: fetchErr } = await supabase
      .from("main_contacts")
      .select("email")
      .in("email", batch);
    if (fetchErr) return NextResponse.json({ error: fetchErr.message }, { status: 500 });
    for (const e of existing ?? []) existingEmails.add(String(e.email).trim().toLowerCase());
  }

  // Step 3: UPSERT all rows by email — if email exists, update ALL fields; if new, insert
  const { data, error } = await supabase
    .from("main_contacts")
    .upsert(uniqueRows, { onConflict: "email" })
    .select();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const inserted = uniqueRows.filter((r) => !existingEmails.has(r.email)).length;
  const updated = uniqueRows.length - inserted;

  return NextResponse.json({
    inserted,
    updated,
    upserted: data?.length ?? uniqueRows.length,
    skipped: 0,
    intraCsvDuplicates,
    skippedRows,
    total: cleanedRows.length,
  }, { status: 201 });
}
