import { Database } from "bun:sqlite";
import { createHash } from "crypto";
import { createDecipheriv } from "crypto";

const BASE_URL = "https://attendance.moneyforward.com";
const CHROME_COOKIE_DB =
  `${process.env.HOME}/Library/Application Support/Google/Chrome/Default/Cookies`;
const CONFIG_PATH = `${process.env.HOME}/.mf-kintai/config.json`;

interface MfConfig {
  officeTemplateId: number;
  remoteTemplateId: number;
  officeLocationId: number;
}

function loadConfig(): MfConfig {
  try {
    const raw = require("fs").readFileSync(CONFIG_PATH, "utf-8");
    return JSON.parse(raw);
  } catch {
    console.error(`設定ファイルが見つかりません: ${CONFIG_PATH}`);
    console.error(`\n以下の内容で作成してください:\n`);
    console.error(JSON.stringify({
      officeTemplateId: 0,
      remoteTemplateId: 0,
      officeLocationId: 0,
    }, null, 2));
    console.error(`\nIDは勤怠編集ページのHTMLソースから確認できます。`);
    process.exit(1);
  }
}

// ── Chrome Cookie 復号 ──

async function getChromePassword(): Promise<string> {
  const proc = Bun.spawn(
    ["security", "find-generic-password", "-s", "Chrome Safe Storage", "-w"],
    { stdout: "pipe", stderr: "pipe" }
  );
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) {
    throw new Error("Chrome Safe Storage key not found in Keychain");
  }
  return out.trim();
}

function deriveKey(password: string): Buffer {
  // PBKDF2-SHA1, salt="saltysalt", iterations=1003, keylen=16
  const crypto = require("crypto");
  return crypto.pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

function decryptCookie(encryptedValue: Buffer, key: Buffer): string {
  // v10 prefix (3 bytes) + AES-128-CBC with IV = 16 spaces
  const data = encryptedValue.subarray(3);
  const iv = Buffer.alloc(16, 0x20); // 16 spaces
  const decipher = createDecipheriv("aes-128-cbc", key, iv);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  // Last 32 bytes are the ASCII hex session ID
  return decrypted.subarray(-32).toString("ascii");
}

async function getSessionId(): Promise<string> {
  const password = await getChromePassword();
  const key = deriveKey(password);

  // Copy DB to temp to avoid lock issues with Chrome
  const tmpDb = `/tmp/mf-kintai-cookies-${Date.now()}.sqlite`;
  await Bun.write(tmpDb, Bun.file(CHROME_COOKIE_DB));

  try {
    const db = new Database(tmpDb, { readonly: true });
    const row = db
      .query(
        "SELECT encrypted_value FROM cookies WHERE host_key = 'attendance.moneyforward.com' AND name = '_session_id'"
      )
      .get() as { encrypted_value: Buffer } | null;
    db.close();

    if (!row) {
      throw new Error(
        "attendance.moneyforward.com の _session_id Cookie が見つかりません。ブラウザでログインしてください。"
      );
    }
    return decryptCookie(Buffer.from(row.encrypted_value), key);
  } finally {
    await Bun.$`rm -f ${tmpDb}`;
  }
}

// ── API クライアント ──

interface PageData {
  form_url: string;
  attendance_models_json: AttendanceModel[];
  office_locations: { value: number; name: string }[];
  attendance_schedule_templates: { id: number; name: string }[];
  events: string[];
}

interface AttendanceRecord {
  id: number | null;
  office_location_id: number;
  event: string;
  attendance_type: string;
  user_modified: boolean;
  date: string;
  time: string;
  marked_for_deletion: boolean;
}

interface AttendanceModel {
  date: string;
  day_type: string;
  judged_day_type: string;
  holiday_name: string | null;
  records: AttendanceRecord[];
  attendance_schedule_template_id: number | null;
  note: string;
}

async function fetchEditPage(
  sessionId: string,
  monthStart: string
): Promise<{ csrf: string; data: PageData }> {
  const url = `${BASE_URL}/my_page/bulk_attendances/${monthStart}/edit`;
  const resp = await fetch(url, {
    headers: { Cookie: `_session_id=${sessionId}` },
  });

  if (resp.status === 302 || resp.status === 401) {
    throw new Error("セッション切れ。ブラウザで再ログインしてください。");
  }
  if (!resp.ok) {
    throw new Error(`GET ${url} failed: ${resp.status}`);
  }

  const html = await resp.text();

  const csrfMatch = html.match(
    /<meta name="csrf-token" content="([^"]+)"/
  );
  if (!csrfMatch) throw new Error("CSRFトークンが取得できません");

  // Extract JSON from <script> tag
  const scriptMatch = html.match(
    /<script[^>]*>\s*(\{"form_url":.*?\})\s*<\/script>/s
  );
  if (!scriptMatch) throw new Error("ページデータが取得できません");

  const data: PageData = JSON.parse(scriptMatch[1]);
  return { csrf: csrfMatch[1], data };
}

async function putAttendance(
  sessionId: string,
  csrf: string,
  formUrl: string,
  payload: object
): Promise<void> {
  const url = `${BASE_URL}${formUrl}`;
  const resp = await fetch(url, {
    method: "PUT",
    headers: {
      Cookie: `_session_id=${sessionId}`,
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`PUT failed: ${resp.status} ${body.slice(0, 200)}`);
  }
}

// ── コマンド ──

function getMonthStart(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01`;
}

function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

async function cmdList(yearMonth?: string) {
  const sessionId = await getSessionId();

  let monthStart: string;
  if (yearMonth) {
    monthStart = `${yearMonth}-01`;
  } else {
    monthStart = getMonthStart(new Date());
  }

  const { data } = await fetchEditPage(sessionId, monthStart);

  console.log(`\n📅 ${monthStart.slice(0, 7)} の勤怠一覧\n`);
  console.log(
    "日付        | 種別   | 出勤  | 退勤  | メモ"
  );
  console.log("------------|--------|-------|-------|-----");

  for (const model of data.attendance_models_json) {
    const dayType =
      model.day_type === "workday" || model.judged_day_type === "workday"
        ? "平日"
        : model.holiday_name || "休日";

    const clockIn = model.records.find((r) => r.event === "clock_in");
    const clockOut = model.records.find((r) => r.event === "clock_out");

    const inTime = clockIn?.time ?? "  -  ";
    const outTime = clockOut?.time ?? "  -  ";
    const note = model.note || "";

    const hasRecords = model.records.length > 0;
    const marker = hasRecords ? "" : dayType === "平日" ? " ⚠" : "";

    console.log(
      `${model.date} | ${dayType.padEnd(6)} | ${inTime} | ${outTime} | ${note}${marker}`
    );
  }
  console.log();
}

interface StampEntry {
  date: string;
  clockIn: string;
  clockOut: string;
}

function buildFormAttributes(
  entries: StampEntry[],
  templateId: number,
  officeLocationId: number,
  data: PageData
) {
  return entries.map((e) => {
    const existing = data.attendance_models_json.find((m) => m.date === e.date);
    const destroyIds: number[] = [];
    if (existing) {
      for (const r of existing.records) {
        if (r.id) destroyIds.push(r.id);
      }
    }
    return {
      date: e.date,
      note: "",
      attendance_schedule_attributes: {
        day_type: "workday",
        attendance_schedule_template_id: templateId,
      },
      attendance_records_attributes: [
        {
          id: null,
          date: e.date,
          event: "clock_in",
          office_location_id: officeLocationId,
          time: e.clockIn,
        },
        {
          id: null,
          date: e.date,
          event: "clock_out",
          office_location_id: officeLocationId,
          time: e.clockOut,
        },
      ],
      destroy_attendance_record_ids: destroyIds,
    };
  });
}

async function cmdStamp(
  dateStr: string,
  clockIn: string,
  clockOut: string,
  remote: boolean
) {
  const entries: StampEntry[] = [{ date: dateStr, clockIn, clockOut }];
  await submitEntries(entries, remote);
}

async function cmdBatch(csvPath: string, remote: boolean) {
  const content = await Bun.file(csvPath).text();
  const entries: StampEntry[] = [];

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [date, clockIn, clockOut] = trimmed.split(",").map((s) => s.trim());
    if (!date || !clockIn || !clockOut) {
      console.error(`⚠️  スキップ（不正な行）: ${line}`);
      continue;
    }
    entries.push({ date, clockIn, clockOut });
  }

  if (entries.length === 0) {
    console.error("❌ 有効なエントリがありません");
    process.exit(1);
  }

  console.log(`📋 ${entries.length}件の勤怠を登録します...\n`);
  await submitEntries(entries, remote);
}

async function submitEntries(entries: StampEntry[], remote: boolean) {
  const config = loadConfig();
  const sessionId = await getSessionId();
  const templateId = remote ? config.remoteTemplateId : config.officeTemplateId;
  const label = remote ? "在宅" : "出社";

  // Group entries by month (API is per-month)
  const byMonth = new Map<string, StampEntry[]>();
  for (const e of entries) {
    const monthStart = getMonthStart(new Date(e.date));
    if (!byMonth.has(monthStart)) byMonth.set(monthStart, []);
    byMonth.get(monthStart)!.push(e);
  }

  for (const [monthStart, monthEntries] of byMonth) {
    const { csrf, data } = await fetchEditPage(sessionId, monthStart);
    const attrs = buildFormAttributes(monthEntries, templateId, config.officeLocationId, data);
    await putAttendance(sessionId, csrf, data.form_url, {
      bulk_attendance_form_attributes: attrs,
    });

    for (const e of monthEntries) {
      console.log(`✅ ${e.date} ${e.clockIn}〜${e.clockOut}（${label}）`);
    }
  }
}

// ── セットアップ ──

async function cmdSetup() {
  const { createInterface } = await import("readline/promises");
  const sessionId = await getSessionId();
  const monthStart = getMonthStart(new Date());
  const { data } = await fetchEditPage(sessionId, monthStart);

  const templates = data.attendance_schedule_templates;
  const locations = data.office_locations;

  if (templates.length === 0 || locations.length === 0) {
    console.error("テンプレートまたはロケーション情報を取得できませんでした。");
    process.exit(1);
  }

  console.log("\n勤務パターン:");
  templates.forEach((t, i) => console.log(`  ${i + 1}) ${t.name} (id: ${t.id})`));

  console.log("\nオフィスロケーション:");
  locations.forEach((l, i) => console.log(`  ${i + 1}) ${l.name} (id: ${l.value})`));

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const officeIdx = parseInt(await rl.question("\n出社パターンの番号: ")) - 1;
    const remoteIdx = parseInt(await rl.question("在宅パターンの番号: ")) - 1;
    const locIdx = parseInt(await rl.question("オフィスロケーションの番号: ")) - 1;

    if (!templates[officeIdx] || !templates[remoteIdx] || !locations[locIdx]) {
      console.error("無効な番号です。");
      process.exit(1);
    }

    const config: MfConfig = {
      officeTemplateId: templates[officeIdx].id,
      remoteTemplateId: templates[remoteIdx].id,
      officeLocationId: locations[locIdx].value,
    };

    const fs = require("fs");
    const path = require("path");
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");

    console.log(`\n設定を保存しました: ${CONFIG_PATH}`);
    console.log(JSON.stringify(config, null, 2));
  } finally {
    rl.close();
  }
}

// ── メイン ──

function usage() {
  console.log(`Usage:
  mf-kintai setup                                     初期設定（テンプレートID等を自動取得）
  mf-kintai list [YYYY-MM]                            今月 or 指定月の勤怠一覧
  mf-kintai stamp [YYYY-MM-DD] HH:MM HH:MM [--remote]  出勤・退勤を登録
  mf-kintai batch -f CSV [--remote]                    CSVから一括登録

CSV format:
  # コメント行
  2026-03-02,10:00,19:00
  2026-03-03,10:30,20:00`);
  process.exit(1);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) return usage();

  const cmd = args[0];

  if (cmd === "setup") {
    await cmdSetup();
  } else if (cmd === "list") {
    await cmdList(args[1]);
  } else if (cmd === "stamp") {
    const remote = args.includes("--remote");
    const positional = args.slice(1).filter((a) => !a.startsWith("--"));

    let dateStr: string;
    let clockIn: string;
    let clockOut: string;

    if (positional.length === 3) {
      [dateStr, clockIn, clockOut] = positional;
    } else if (positional.length === 2) {
      dateStr = formatDate(new Date());
      [clockIn, clockOut] = positional;
    } else {
      return usage();
    }

    await cmdStamp(dateStr, clockIn, clockOut, remote);
  } else if (cmd === "batch") {
    const remote = args.includes("--remote");
    const fIdx = args.indexOf("-f");
    if (fIdx === -1 || !args[fIdx + 1]) {
      console.error("❌ -f <CSVファイル> を指定してください");
      return usage();
    }
    await cmdBatch(args[fIdx + 1], remote);
  } else {
    usage();
  }
}

main().catch((e) => {
  console.error(`❌ ${e.message}`);
  process.exit(1);
});
