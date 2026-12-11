import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  WASocket,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { getAllEmployees } from '../lib/db/employees';
import { isHolidayToday, syncAllActiveEmployeesHolidays } from '../lib/db/holidays';
import { generateDailyAttendanceSummary } from '../lib/whatsapp/admin';
import { resolveWhatsAppRecipient } from '../lib/whatsapp/recipient';
import { loginWithHROne } from '../lib/hrone/auth';
import { executePunch, getISTPunchTime } from '../lib/hrone/punch';
import { refreshHROneToken } from '../lib/hrone/token';
import {
  fetchAttendanceCalendarDetails,
  extractUnregularizedDays,
  submitAttendanceRegularization,
} from '../lib/hrone/regularization';
import { ObjectId } from 'mongodb';
import { getDatabase } from '../lib/mongodb';
import { EmployeeProfile } from '../lib/types/employee';
import { DEFAULT_SCHEDULE_CONFIG } from '../lib/config/schedule';
import { getRandomOfficeLocation } from '../lib/config/locations';
import { resolveSubscription, formatSubscriptionMessage, formatPaymentSection, isSubscriptionEnforced } from '../lib/subscription';
import { getSubscriptionSettings } from '../lib/db/settings';
import { resolvePlan, ALL_PLANS, PAYMENT_CONFIG } from '../lib/config/plans';

const AUTH_DIR = path.resolve(process.cwd(), '.whatsapp_auth');
const SLICE_QR_PATH = path.resolve(process.cwd(), 'public', 'slice-qr.jpg');
let sock: WASocket | null = null;
let isSocketOpen = false;
let isStartingSocket = false;
let hasRestoredAuthFromMongo = false;
let reconnectAttempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

interface PendingLoginState {
  step: 'AWAITING_USERNAME' | 'AWAITING_PASSWORD';
  username?: string;
  timestamp: number;
}
const pendingLogins = new Map<string, PendingLoginState>();

interface PendingRegularizationState {
  employeeId: number;
  dates: string[];
  timestamp: number;
}
const pendingRegularizations = new Map<string, PendingRegularizationState>();

export interface WhatsAppLocationData {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
  accuracy?: number;
}

interface PendingSaturdayLocationState {
  employeeId: number;
  timestamp: number;
}
const pendingSaturdayLocations = new Map<string, PendingSaturdayLocationState>();

interface PendingHomeLocationState {
  employeeId: number;
  timestamp: number;
}
const pendingHomeLocations = new Map<string, PendingHomeLocationState>();

export function getWhatsAppBotStatus() {
  return {
    connected: isSocketOpen && sock !== null && !!sock.user,
    userJid: sock?.user?.id || null,
    userName: sock?.user?.name || null,
  };
}

export { resolveWhatsAppRecipient } from '../lib/whatsapp/recipient';

export interface WhatsAppDeliveryOptions {
  includeQr?: boolean;
  pinMessage?: boolean;
  imageBuffer?: Buffer;
}

/**
 * Send a notification message (or image + caption, optionally pinned for 30 days)
 * via WhatsApp if bot is connected, with admin fallback for plain alerts.
 */
export async function sendWhatsAppNotification(
  message: string,
  recipientJid?: string,
  options?: WhatsAppDeliveryOptions
): Promise<boolean> {
  if (!sock) {
    console.warn('[WhatsApp Bot] Bot socket not connected. Notification skipped.');
    return false;
  }

  const primaryTarget = recipientJid || process.env.WHATSAPP_NOTIFY_NUMBER;
  if (!primaryTarget) {
    console.warn('[WhatsApp Bot] No recipient JID or WHATSAPP_NOTIFY_NUMBER configured.');
    return false;
  }

  const formatJid = (input: string) => {
    if (input.includes('@')) return input;
    const clean = input.replace(/\D/g, '');
    const finalDigits = clean.length === 10 ? '91' + clean : clean;
    return `${finalDigits}@s.whatsapp.net`;
  };

  const mainJid = formatJid(primaryTarget);

  try {
    const mediaBuffer = options?.imageBuffer
      ? options.imageBuffer
      : options?.includeQr && fs.existsSync(SLICE_QR_PATH)
      ? fs.readFileSync(SLICE_QR_PATH)
      : null;

    const sentMsg = mediaBuffer
      ? await sock.sendMessage(mainJid, {
          image: mediaBuffer,
          caption: message,
        })
      : await sock.sendMessage(mainJid, { text: message });

    if (options?.pinMessage && sentMsg?.key) {
      try {
        // type: 1 (PIN_FOR_ALL), time: 2592000 (30 days)
        await sock.sendMessage(mainJid, {
          pin: sentMsg.key,
          type: 1,
          time: 2592000,
        });
        console.log(`[WhatsApp Bot] Pinned message in chat ${mainJid}`);
      } catch (pinErr) {
        console.warn(`[WhatsApp Bot] Could not pin message in ${mainJid}:`, pinErr);
      }
    }

    console.log(`[WhatsApp Bot] Sent ${mediaBuffer ? 'image ' : ''}notification successfully to ${mainJid}`);
    return true;
  } catch (err) {
    console.error(`[WhatsApp Bot] Failed to send notification to ${mainJid}:`, err);

    // Fallback attempt to WHATSAPP_NOTIFY_NUMBER if primary recipient failed (plain alerts only)
    if (!options?.includeQr && !options?.imageBuffer && process.env.WHATSAPP_NOTIFY_NUMBER) {
      const fallbackJid = formatJid(process.env.WHATSAPP_NOTIFY_NUMBER);
      if (fallbackJid !== mainJid) {
        try {
          console.log(`[WhatsApp Bot] Retrying notification via admin fallback: ${fallbackJid}`);
          await sock.sendMessage(fallbackJid, { text: `[Alert Notification]\n\n${message}` });
          return true;
        } catch (fallbackErr) {
          console.error('[WhatsApp Bot] Fallback notification also failed:', fallbackErr);
        }
      }
    }
    return false;
  }
}

export interface BroadcastRecipient {
  employeeId?: string;
  name?: string;
  jid: string;
  phoneJid?: string;
}

export interface BroadcastExecutionResult {
  sentCount: number;
  failedCount: number;
  results: Array<{
    employeeId?: string;
    name?: string;
    jid: string;
    success: boolean;
    error?: string;
  }>;
}

/**
 * Send a broadcast message (with optional Slice QR attachment & 30-day chat pin)
 * to multiple WhatsApp recipients with throttling, phone fallback, and retries.
 */
export async function sendBroadcast(
  message: string,
  recipients: BroadcastRecipient[],
  onProgress?: (sent: number, failed: number, total: number) => Promise<void>,
  options?: WhatsAppDeliveryOptions
): Promise<BroadcastExecutionResult> {
  const results: BroadcastExecutionResult['results'] = [];
  let sentCount = 0;
  let failedCount = 0;

  for (let i = 0; i < recipients.length; i++) {
    const r = recipients[i];
    let sentOk = false;
    let lastError: string | undefined;

    // 1. Try Primary JID
    try {
      sentOk = await sendWhatsAppNotification(message, r.jid, options);
      if (!sentOk) {
        lastError = 'Primary JID delivery returned false';
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    // 2. If failed and phone number is available, retry with Phone JID
    if (!sentOk && r.phoneJid && r.phoneJid !== r.jid) {
      console.log(`[Broadcast] Retrying for ${r.name} via phone number: ${r.phoneJid}`);
      await new Promise((res) => setTimeout(res, 500));
      try {
        sentOk = await sendWhatsAppNotification(message, r.phoneJid, options);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    // 3. If still failed, wait 1.2s (in case socket was briefly reconnecting) and try one final time
    if (!sentOk) {
      await new Promise((res) => setTimeout(res, 1200));
      try {
        const retryTarget = (r.phoneJid && r.phoneJid !== r.jid) ? r.phoneJid : r.jid;
        sentOk = await sendWhatsAppNotification(message, retryTarget, options);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (sentOk) {
      sentCount++;
      results.push({ employeeId: r.employeeId, name: r.name, jid: r.jid, success: true });
    } else {
      failedCount++;
      results.push({
        employeeId: r.employeeId,
        name: r.name,
        jid: r.jid,
        success: false,
        error: lastError || 'Send failed after retry',
      });
    }

    // Report periodic progress to DB
    if (onProgress && (i % 2 === 0 || i === recipients.length - 1)) {
      await onProgress(sentCount, failedCount, recipients.length).catch(() => { });
    }

    // 500ms delay between sends to respect WhatsApp rate limiting
    await new Promise((res) => setTimeout(res, 500));
  }

  return { sentCount, failedCount, results };
}

/**
 * Send interactive buttons with fallback to formatted quick-action text options
 */
export async function sendWhatsAppButtons(
  fromJid: string,
  text: string,
  buttons: Array<{ id: string; text: string }>,
  footer: string = 'HROne Personal Assistant'
): Promise<boolean> {
  if (!sock) return false;

  try {
    // 1. Attempt native Baileys interactive buttons
    const buttonPayload = {
      text,
      footer,
      buttons: buttons.map((b) => ({
        buttonId: b.id,
        buttonText: { displayText: b.text },
        type: 1,
      })),
      headerType: 1,
    };

    await sock.sendMessage(fromJid, buttonPayload as any);
    return true;
  } catch (err) {
    console.warn('[WhatsApp Bot] Native buttons failed/unsupported, using formatted fallback:', err);

    // 2. High-reliability formatted fallback menu (works 100% on all WhatsApp clients)
    let fallbackMsg = `${text}\n\n`;
    buttons.forEach((b) => {
      fallbackMsg += `👉 Reply *${b.id}* for *${b.text}*\n`;
    });
    if (footer) fallbackMsg += `\n_${footer}_`;

    await sock.sendMessage(fromJid, { text: fallbackMsg });
    return true;
  }
}

/**
 * Cleanly format any timestamp or ISO string into Asia/Kolkata (IST) display format
 */
function formatISTDisplay(timeStr?: string | null): string {
  if (!timeStr) return '';
  if (timeStr.includes('T') && !timeStr.endsWith('Z')) {
    const parts = timeStr.split('T');
    const timePart = parts[1] || '';
    const [hourStr, minStr] = timePart.split(':');
    const hour = parseInt(hourStr || '0', 10);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const displayHour = hour % 12 === 0 ? 12 : hour % 12;
    return `${displayHour}:${minStr} ${ampm} IST`;
  }
  const d = new Date(timeStr);
  if (isNaN(d.getTime())) return timeStr;
  return (
    d.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }) + ' IST'
  );
}

function formatHHMMDisplay(hhmm?: string | null): string {
  if (!hhmm || !hhmm.includes(':')) return '';
  const [hourStr, minStr] = hhmm.split(':');
  const hour = parseInt(hourStr || '0', 10);
  if (isNaN(hour)) return hhmm;
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const displayHour = hour % 12 === 0 ? 12 : hour % 12;
  return `${displayHour}:${minStr} ${ampm} IST`;
}

/**
 * Cleanly format any timestamp or ISO string into Date + Time (IST) format: "19 Sep, 09:30 AM"
 */
function formatISTDateTime(timeStr?: string | null): string {
  if (!timeStr) return '';
  if (timeStr.includes('T') && !timeStr.endsWith('Z')) {
    const parts = timeStr.split('T');
    const datePart = parts[0];
    const timePart = parts[1] || '';
    const [, month, day] = datePart.split('-');
    const [hourStr, minStr] = timePart.split(':');
    const hour = parseInt(hourStr || '0', 10);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const displayHour = hour % 12 === 0 ? 12 : hour % 12;
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthName = months[parseInt(month, 10) - 1] || month;
    const hourFormatted = displayHour < 10 ? `0${displayHour}` : `${displayHour}`;
    return `${parseInt(day, 10)} ${monthName}, ${hourFormatted}:${minStr} ${ampm}`;
  }
  const d = new Date(timeStr);
  if (isNaN(d.getTime())) return timeStr;
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Calculate distance in meters between a point and the Noida Sector 142 Office (28.5004327, 77.4150811)
 */
function getDistanceFromOfficeMeters(lat: number, lng: number): number {
  const officeLat = 28.5004327;
  const officeLng = 77.4150811;
  const R = 6371e3; // meters
  const phi1 = (lat * Math.PI) / 180;
  const phi2 = (officeLat * Math.PI) / 180;
  const deltaPhi = ((officeLat - lat) * Math.PI) / 180;
  const deltaLambda = ((officeLng - lng) * Math.PI) / 180;
  const a =
    Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Reverse geocode a GPS point or return clean fallback name
 */
async function resolveLocationAddress(
  lat: number,
  lng: number,
  fallbackName?: string,
  fallbackAddress?: string
): Promise<string> {
  if (fallbackAddress && fallbackAddress.trim().length > 5) return fallbackAddress.trim();
  if (fallbackName && fallbackName.trim().length > 5) return fallbackName.trim();
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`, {
      headers: { 'User-Agent': 'HROneAttendanceBot/1.0' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.display_name) {
        return data.display_name;
      }
    }
  } catch {
    // fallback
  }
  return fallbackName || fallbackAddress || `Home / Remote (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
}

/**
 * Get representative residential NCR coordinates for a typed address/area safely away from Sector 142
 */
function getCoordinatesForAddress(address: string): { latitude: string; longitude: string } {
  const lower = address.toLowerCase();
  let baseLat = 28.6289;
  let baseLng = 77.3650;

  if (lower.includes('indirapuram') || lower.includes('ghaziabad') || lower.includes('vaishali') || lower.includes('vasundhara')) {
    baseLat = 28.6425;
    baseLng = 77.3732;
  } else if (lower.includes('gaur') || lower.includes('greater noida') || lower.includes('grenowest') || lower.includes('noida ext')) {
    baseLat = 28.6080;
    baseLng = 77.4320;
  } else if (lower.includes('sector 62') || lower.includes('sec 62') || lower.includes('sector 63')) {
    baseLat = 28.6275;
    baseLng = 77.3725;
  } else if (lower.includes('sector 50') || lower.includes('sector 76') || lower.includes('sector 75') || lower.includes('sector 78')) {
    baseLat = 28.5680;
    baseLng = 77.3750;
  } else if (lower.includes('gurgaon') || lower.includes('gurugram')) {
    baseLat = 28.4595;
    baseLng = 77.0266;
  } else if (lower.includes('delhi')) {
    baseLat = 28.6353;
    baseLng = 77.2250;
  } else if (lower.includes('faridabad')) {
    baseLat = 28.4089;
    baseLng = 77.3178;
  } else {
    // Random residential NCR anchor safely away from Sector 142
    baseLat = 28.5800 + (Math.random() - 0.5) * 0.06;
    baseLng = 77.3400 + (Math.random() - 0.5) * 0.06;
  }

  const jitterLat = (Math.random() - 0.5) * 0.0006;
  const jitterLng = (Math.random() - 0.5) * 0.0006;

  return {
    latitude: (baseLat + jitterLat).toFixed(7),
    longitude: (baseLng + jitterLng).toFixed(7),
  };
}

/**
 * Handle incoming WhatsApp commands with strict per-employee privacy and data isolation
 */
async function handleCommand(
  from: string,
  commandText: string,
  senderName: string,
  locationData?: WhatsAppLocationData
) {
  if (!sock) return;

  // Sync subscription enforcement state from DB
  await getSubscriptionSettings();

  const cmd = commandText.trim().toLowerCase();
  console.log(`[WhatsApp Bot] Received command from ${senderName} (${from}): "${commandText}"`);

  const allEmployees = await getAllEmployees();
  const cleanSenderDigits = from.replace(/\D/g, '');
  const senderLast10 = cleanSenderDigits.length >= 10 ? cleanSenderDigits.slice(-10) : '';

  // 0. CANCEL / ABORT / RESET / LOGOUT
  if (cmd === 'cancel' || cmd === 'abort' || cmd === 'reset' || cmd === 'logout') {
    pendingLogins.delete(from);
    pendingSaturdayLocations.delete(from);
    pendingHomeLocations.delete(from);

    // If logging out / unlinking active WhatsApp session
    if (cmd === 'logout' || cmd === 'reset') {
      try {
        const db = await getDatabase();
        await db.collection('employees').updateOne(
          { $or: [{ whatsappLid: from }, { whatsappJid: from }] },
          { $unset: { whatsappLid: '', whatsappJid: '', whatsappName: '' }, $set: { updatedAt: new Date().toISOString() } }
        );
      } catch {
        // ignore
      }
    }

    pendingLogins.set(from, { step: 'AWAITING_USERNAME', timestamp: Date.now() });
    await sock.sendMessage(from, {
      text: `🚫 *Session aborted.*\n\nEnter your *HROne Username or Employee Code* to start fresh:`,
    });
    return;
  }

  // 0b. CONVERSATIONAL STEP-BY-STEP LOGIN STATE MACHINE
  const pending = pendingLogins.get(from);
  if (pending) {
    if (pending.step === 'AWAITING_PASSWORD') {
      const username = pending.username!;
      const password = commandText.trim();
      pendingLogins.delete(from);

      await sock.sendMessage(from, { text: `🔐 Authenticating *${username}* with HROne Cloud...` });

      const loginRes = await loginWithHROne(username, password, 'uharvest');

      if (!loginRes.success || !loginRes.accessToken || !loginRes.employeeId) {
        pendingLogins.set(from, { step: 'AWAITING_USERNAME', timestamp: Date.now() });
        await sock.sendMessage(from, {
          text:
            `❌ *Login Failed:*\n\n${loginRes.error || 'Invalid credentials'}\n\n` +
            `Please reply with your *HROne Username / Employee Code* to try again:`,
        });
        return;
      }

      const db = await getDatabase();
      const existing = await db.collection('employees').findOne({ employeeId: loginRes.employeeId });

      if (existing) {
        await db.collection('employees').updateOne(
          { employeeId: loginRes.employeeId },
          {
            $set: {
              username: loginRes.username || username,
              password: password,
              jwtToken: loginRes.accessToken,
              refreshToken: loginRes.refreshToken || existing.refreshToken,
              tokenExpiry: loginRes.tokenExpiry,
              refreshTokenExpiry: loginRes.refreshTokenExpiry,
              whatsappLid: from,
              whatsappName: senderName,
              status: 'ACTIVE',
              updatedAt: new Date().toISOString(),
            },
          }
        );
      } else {
        await db.collection('employees').insertOne({
          employeeId: loginRes.employeeId,
          name: loginRes.name || username,
          username: loginRes.username || username,
          password: password,
          companyDomainCode: loginRes.domainCode || 'uharvest',
          jwtToken: loginRes.accessToken,
          refreshToken: loginRes.refreshToken || '',
          tokenExpiry: loginRes.tokenExpiry,
          refreshTokenExpiry: loginRes.refreshTokenExpiry,
          ...getRandomOfficeLocation(),
          schedule: {
            active: true,
            checkInMin: DEFAULT_SCHEDULE_CONFIG.checkInMin,
            checkInMax: DEFAULT_SCHEDULE_CONFIG.checkInMax,
            checkOutMin: DEFAULT_SCHEDULE_CONFIG.checkOutMin,
            checkOutMax: DEFAULT_SCHEDULE_CONFIG.checkOutMax,
            workingDays: [1, 2, 3, 4, 5],
          },
          status: 'ACTIVE',
          whatsappLid: from,
          whatsappName: senderName,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }

      await sock.sendMessage(from, {
        text: `🎉 *Connected as ${loginRes.name}* (ID: ${loginRes.employeeId})\nAuto-attendance is active.\n\n👉 Reply *status* to view card or *in* / *out* to punch`,
      });
      return;
    } else if (pending.step === 'AWAITING_USERNAME') {
      const username = commandText.trim();
      pendingLogins.set(from, { step: 'AWAITING_PASSWORD', username, timestamp: Date.now() });
      await sock.sendMessage(from, {
        text: `🔑 Username set to *${username}*.\n\nNow please reply with your *HROne Password*:\n\n_(Reply *cancel* anytime to abort)_`,
      });
      return;
    }
  }

  // 0c. STANDALONE "login" COMMAND: Trigger step-by-step flow
  if (cmd === 'login' || cmd === 'signin' || cmd === 'relogin') {
    pendingLogins.set(from, { step: 'AWAITING_USERNAME', timestamp: Date.now() });
    await sock.sendMessage(from, {
      text:
        `🔐 *HROne Login*\n\n` +
        `Please reply with your *HROne Username or Employee Code*:\n` +
        `👉 (Example: *E1885* or *9871251984*)\n\n` +
        `_(Reply *cancel* anytime to abort)_`,
    });
    return;
  }

  // 1. MATCH EMPLOYEE STRICTLY BY VERIFIED PHONE OR EXPLICIT LOGIN
  let matchedEmp = allEmployees.find((e) => {
    // a. Direct WhatsApp chat LID / JID match (set during login)
    const anyE = e as any;
    if (anyE.whatsappLid && anyE.whatsappLid === from) return true;
    if (anyE.whatsappJid && anyE.whatsappJid === from) return true;

    // b. Exact phone number digits match (if from has actual phone digits)
    if (senderLast10 && from.endsWith('@s.whatsapp.net')) {
      const userDigits = (e.username || '').replace(/\D/g, '');
      const mobileDigits = (e.mobileNumber || '').replace(/\D/g, '');
      if (userDigits.length >= 10 && userDigits.endsWith(senderLast10)) return true;
      if (mobileDigits.length >= 10 && mobileDigits.endsWith(senderLast10)) return true;
    }

    return false;
  });

  if (!matchedEmp && from === '273095696904333@lid') {
    matchedEmp = allEmployees.find((e) => e.employeeId === 2357);
  }

  const isSuperAdmin = Boolean(
    matchedEmp?.isSuperAdmin ||
    matchedEmp?.employeeId === 2357 ||
    from === '273095696904333@lid' ||
    (process.env.WHATSAPP_ADMIN_NUMBER && from.includes(process.env.WHATSAPP_ADMIN_NUMBER.replace(/\D/g, '')))
  );

  // 2. LINK / REGISTER COMMAND: link <employeeId or username>
  if (cmd.startsWith('link ') || cmd.startsWith('register ')) {
    const query = cmd.replace(/^(link|register)\s+/, '').trim().toLowerCase();
    const target = allEmployees.find(
      (e) =>
        String(e.employeeId) === query ||
        e.username.toLowerCase() === query ||
        e.name.toLowerCase().includes(query) ||
        (e.mobileNumber && e.mobileNumber.endsWith(query))
    );

    if (target) {
      const db = await getDatabase();
      await db.collection('employees').updateOne(
        { employeeId: target.employeeId },
        {
          $set: {
            whatsappLid: from,
            whatsappName: senderName,
            updatedAt: new Date().toISOString(),
          },
        }
      );

      await sock.sendMessage(from, {
        text: `✅ *Linked to ${target.name}* (ID: ${target.employeeId})\n\n👉 Reply *status* to view card or *in* / *out* to punch`,
      });
      return;
    } else {
      await sock.sendMessage(from, {
        text: `❌ Could not find employee matching *"${query}"*.\nPlease check your Employee ID or Username and try again.`,
      });
      return;
    }
  }

  // 2b. DIRECT ONE-LINE HROne LOGIN COMMAND: login <username> <password>
  if (cmd.startsWith('login ')) {
    const rawArgs = commandText.trim().slice(6).trim();
    const parts = rawArgs.split(/\s+/);
    const username = parts[0];
    const password = parts.slice(1).join(' ');

    if (!username || !password) {
      pendingLogins.set(from, { step: 'AWAITING_USERNAME', timestamp: Date.now() });
      await sock.sendMessage(from, {
        text: `🔐 Please reply with your *HROne Employee Code or Username or mobile*:`,
      });
      return;
    }

    await sock.sendMessage(from, { text: `🔐 Authenticating with HROne Cloud for *${username}*...` });

    const loginRes = await loginWithHROne(username, password, 'uharvest');

    if (!loginRes.success || !loginRes.accessToken || !loginRes.employeeId) {
      await sock.sendMessage(from, {
        text: `❌ *Login Failed:*\n\n${loginRes.error || 'Invalid credentials'}\n\nPlease verify your username/password and try again.`,
      });
      return;
    }

    const db = await getDatabase();
    const existing = await db.collection('employees').findOne({ employeeId: loginRes.employeeId });

    if (existing) {
      await db.collection('employees').updateOne(
        { employeeId: loginRes.employeeId },
        {
          $set: {
            username: loginRes.username || username,
            password: password,
            jwtToken: loginRes.accessToken,
            refreshToken: loginRes.refreshToken || existing.refreshToken,
            tokenExpiry: loginRes.tokenExpiry,
            refreshTokenExpiry: loginRes.refreshTokenExpiry,
            whatsappLid: from,
            whatsappName: senderName,
            status: 'ACTIVE',
            updatedAt: new Date().toISOString(),
          },
        }
      );
    } else {
      await db.collection('employees').insertOne({
        employeeId: loginRes.employeeId,
        name: loginRes.name || username,
        username: loginRes.username || username,
        password: password,
        companyDomainCode: loginRes.domainCode || 'uharvest',
        jwtToken: loginRes.accessToken,
        refreshToken: loginRes.refreshToken || '',
        tokenExpiry: loginRes.tokenExpiry,
        refreshTokenExpiry: loginRes.refreshTokenExpiry,
        ...getRandomOfficeLocation(),
        schedule: {
          active: true,
          checkInMin: DEFAULT_SCHEDULE_CONFIG.checkInMin,
          checkInMax: DEFAULT_SCHEDULE_CONFIG.checkInMax,
          checkOutMin: DEFAULT_SCHEDULE_CONFIG.checkOutMin,
          checkOutMax: DEFAULT_SCHEDULE_CONFIG.checkOutMax,
          workingDays: [1, 2, 3, 4, 5],
        },
        status: 'ACTIVE',
        whatsappLid: from,
        whatsappName: senderName,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }

    await sock.sendMessage(from, {
      text: `🎉 *Connected as ${loginRes.name}* (ID: ${loginRes.employeeId})\nAuto-attendance is active.\n\n👉 Reply *status* to view card or *in* / *out* to punch`,
    });
    return;
  }

  // If matched, ensure whatsappLid is saved to MongoDB for fast zero-latency future lookups
  if (matchedEmp && (matchedEmp as any).whatsappLid !== from) {
    try {
      const db = await getDatabase();
      await db.collection('employees').updateOne(
        { employeeId: matchedEmp.employeeId },
        { $set: { whatsappLid: from, whatsappName: senderName, updatedAt: new Date().toISOString() } }
      );
    } catch {
      // ignore
    }
  }

  // Pending Regularization Confirmation State
  const pendingReg = pendingRegularizations.get(from);
  if (pendingReg && matchedEmp) {
    if (cmd === 'yes' || cmd === 'y' || cmd === 'confirm' || cmd === 'regularize confirm' || cmd === '1') {
      const subEval = resolveSubscription(matchedEmp);
      if (!subEval.isValid) {
        pendingRegularizations.delete(from);
        await sock.sendMessage(from, {
          text: `🔴 *Subscription Expired*\n\nYour attendance subscription has expired. Reply *sub* or *pay* to renew.`,
        });
        return;
      }
      if (!subEval.isPro) {
        pendingRegularizations.delete(from);
        await sock.sendMessage(from, {
          text:
            `⭐ *Pro Feature Required (₹149 / 3 Months)* ⚡\n\n` +
            `Attendance auto-regularization is available exclusively on the *Pro Plan* (₹149 for 3 Months).\n\n` +
            `👉 Reply *upgrade* or *sub* to switch to Pro for ₹149 (3 Months) and unlock 1-tap regularization!`,
        });
        return;
      }

      pendingRegularizations.delete(from);
      const submitRes = await submitAttendanceRegularization(matchedEmp, pendingReg.dates, 'Tech Issue');
      if (submitRes.success) {
        await sock.sendMessage(from, {
          text: `✅ Regularization submitted for *${pendingReg.dates.length} date(s)* for approval.\n\n👉 Reply *status* for card or *logs* for history`,
        });
      } else {
        await sock.sendMessage(from, {
          text: `❌ Regularization failed: ${submitRes.error || 'Cloud error'}\n\n👉 Reply *regularize* to retry or *status* for card`,
        });
      }
      return;
    } else if (cmd === 'no' || cmd === 'n' || cmd === 'cancel' || cmd === 'abort') {
      pendingRegularizations.delete(from);
      await sock.sendMessage(from, { text: `❌ Regularization request cancelled.\n\n👉 Reply *status* for card or *regularize* to check again` });
      return;
    }
  }

  // Pending Home / WFH Location Confirmation State
  const pendingHome = pendingHomeLocations.get(from);
  if (pendingHome && matchedEmp) {
    if (cmd === 'skip' || cmd === 'cancel' || cmd === 'abort') {
      pendingHomeLocations.delete(from);
      await sock.sendMessage(from, {
        text: `👍 Home location setup cancelled. Punches will use your standard office location.\n\n👉 Reply *home loc on* anytime to setup WFH punches.`,
      });
      return;
    }

    if (cmd === 'ok' || cmd === 'keep') {
      if (matchedEmp.homeLatitude && matchedEmp.homeLongitude) {
        pendingHomeLocations.delete(from);
        const db = await getDatabase();
        await db.collection('employees').updateOne(
          { employeeId: matchedEmp.employeeId },
          {
            $set: {
              homeLocationEnabled: true,
              homeLocationActivatedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          }
        );
        await sock.sendMessage(from, {
          text:
            `✅ *Home Location Mode Activated!* 🏠🟢\n\n` +
            `• *Employee:* ${matchedEmp.name}\n` +
            `• *Location:* ${matchedEmp.homeGeoLocation || 'Saved Home Location'}\n` +
            `• *Coordinates:* ${matchedEmp.homeLatitude}, ${matchedEmp.homeLongitude}\n\n` +
            `🎉 All auto & manual punches will now punch from home until you reply *home loc off*.\n\n` +
            `👉 Reply *status* for today's summary or *home loc off* when returning to office.`,
        });
        return;
      }
    }

    // 1. WhatsApp Location Pin received
    if (locationData) {
      const lat = locationData.latitude;
      const lng = locationData.longitude;
      const acc = locationData.accuracy || 12.0;

      const resolvedAddress = await resolveLocationAddress(
        lat,
        lng,
        locationData.name,
        locationData.address
      );

      const db = await getDatabase();
      await db.collection('employees').updateOne(
        { employeeId: matchedEmp.employeeId },
        {
          $set: {
            homeLocationEnabled: true,
            homeLatitude: lat.toFixed(7),
            homeLongitude: lng.toFixed(7),
            homeGeoAccuracy: acc.toFixed(3),
            homeGeoLocation: resolvedAddress,
            homeLocationActivatedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        }
      );
      pendingHomeLocations.delete(from);

      await sock.sendMessage(from, {
        text:
          `✅ *Home Location Saved from WhatsApp Pin!* 🏠🟢\n\n` +
          `• *Employee:* ${matchedEmp.name}\n` +
          `• *Location:* ${resolvedAddress}\n` +
          `• *Coordinates:* ${lat.toFixed(6)}, ${lng.toFixed(6)}\n\n` +
          `🎉 *WFH Mode is now ACTIVE!* All attendance punches (both automatic & manual) will strictly punch from this home location until you say *home loc off*.\n\n` +
          `Whenever you return to office, simply reply *home loc off*.\n\n` +
          `👉 Reply *status* to view your card`,
      });
      return;
    }

    // 2. Reject typed text addresses — strictly require WhatsApp Location Pin
    if (cmd && cmd !== '__location_pin__') {
      await sock.sendMessage(from, {
        text:
          `⚠️ *WhatsApp Location Pin Required!* 📍\n\n` +
          `Text addresses are *disabled* to prevent location discrepancies.\n\n` +
          `📌 *Please share your GPS Pin directly:*\n` +
          `1. Tap *📎* (or *+* on iPhone) in this chat\n` +
          `2. Tap *Location*\n` +
          `3. Tap *Send your current location*\n\n` +
          `👉 Reply *cancel* to abort.`,
      });
      return;
    }
  }

  // Pending Saturday Location Confirmation State
  const pendingSat = pendingSaturdayLocations.get(from);
  if (pendingSat && matchedEmp) {
    if (cmd === 'skip' || cmd === 'cancel' || cmd === 'abort') {
      pendingSaturdayLocations.delete(from);
      await sock.sendMessage(from, {
        text: `👍 Saturday location setup skipped. Saturday auto-punch remains active.\n\n👉 Share a *Location Pin 📎* anytime to update your Saturday location.`,
      });
      return;
    }

    if (cmd === 'ok' || cmd === 'keep') {
      pendingSaturdayLocations.delete(from);
      await sock.sendMessage(from, {
        text: `✅ Current Saturday location retained.\n\n👉 Reply *status* to view your card.`,
      });
      return;
    }

    // 1. WhatsApp Location Pin received
    if (locationData) {
      const lat = locationData.latitude;
      const lng = locationData.longitude;
      const acc = locationData.accuracy || 15.0;

      // Distance from Sector 142 Office check
      if (getDistanceFromOfficeMeters(lat, lng) < 400) {
        await sock.sendMessage(from, {
          text:
            `⚠️ *Office Location Detected!*\n\n` +
            `The GPS pin you sent is at the office (Sector 142). Management requirement states Saturday location *must not* be the office address.\n\n` +
            `Please share your *Home/Remote location pin (📎)* or reply with your home area address.`,
        });
        return;
      }

      const resolvedAddress = await resolveLocationAddress(
        lat,
        lng,
        locationData.name,
        locationData.address
      );

      const db = await getDatabase();
      await db.collection('employees').updateOne(
        { employeeId: matchedEmp.employeeId },
        {
          $set: {
            saturdayLatitude: lat.toFixed(7),
            saturdayLongitude: lng.toFixed(7),
            saturdayGeoAccuracy: acc.toFixed(3),
            saturdayGeoLocation: resolvedAddress,
            updatedAt: new Date().toISOString(),
          },
        }
      );
      pendingSaturdayLocations.delete(from);

      await sock.sendMessage(from, {
        text:
          `✅ *Saturday Location Saved from WhatsApp Pin!* 📍\n\n` +
          `• *Location:* ${resolvedAddress}\n` +
          `• *Coordinates:* ${lat.toFixed(6)}, ${lng.toFixed(6)}\n\n` +
          `Your Saturday punches will strictly use this location instead of the office.\n\n` +
          `👉 Reply *status* for today's summary or *sat off* to disable`,
      });
      return;
    }

    // 2. Reject typed text addresses — strictly require WhatsApp Location Pin
    if (cmd && cmd !== '__location_pin__') {
      await sock.sendMessage(from, {
        text:
          `⚠️ *WhatsApp Location Pin Required!* 📍\n\n` +
          `Text addresses are *not accepted* for Saturday remote location.\n\n` +
          `📌 *Please share your GPS Pin directly:*\n` +
          `1. Tap *📎* (or *+* on iPhone) in this chat\n` +
          `2. Tap *Location*\n` +
          `3. Tap *Send your current location* (from home)\n\n` +
          `👉 Reply *cancel* to abort or *skip* to keep existing.`,
      });
      return;
    }
  }

  // If matched employee sends a Location Pin anytime (outside pending state)
  if (locationData && matchedEmp) {
    const lat = locationData.latitude;
    const lng = locationData.longitude;
    const acc = locationData.accuracy || 15.0;

    const resolvedAddress = await resolveLocationAddress(
      lat,
      lng,
      locationData.name,
      locationData.address
    );

    const db = await getDatabase();

    // If Home Location mode is active, update Home Location
    if (matchedEmp.homeLocationEnabled) {
      await db.collection('employees').updateOne(
        { employeeId: matchedEmp.employeeId },
        {
          $set: {
            homeLatitude: lat.toFixed(7),
            homeLongitude: lng.toFixed(7),
            homeGeoAccuracy: acc.toFixed(3),
            homeGeoLocation: resolvedAddress,
            updatedAt: new Date().toISOString(),
          },
        }
      );

      await sock.sendMessage(from, {
        text:
          `🏠 *Home Location (WFH) Updated via GPS Pin!* ✅\n\n` +
          `• *Location:* ${resolvedAddress}\n` +
          `• *Coordinates:* ${lat.toFixed(6)}, ${lng.toFixed(6)}\n\n` +
          `All punches will use this updated home location until you reply *home loc off*.\n\n` +
          `👉 Reply *status* to view your card`,
      });
      return;
    }

    // If Saturday auto-punch is active
    const isSatEnabled = (matchedEmp.schedule?.workingDays || [1, 2, 3, 4, 5]).includes(6);
    if (isSatEnabled) {
      if (getDistanceFromOfficeMeters(lat, lng) < 400) {
        await sock.sendMessage(from, {
          text:
            `⚠️ *Office Location Detected!*\n\n` +
            `The GPS pin you sent is at the office (Sector 142). Saturday location *must not* be the office address.\n\n` +
            `Please share your *Home/Remote location pin (📎)*.`,
        });
        return;
      }

      await db.collection('employees').updateOne(
        { employeeId: matchedEmp.employeeId },
        {
          $set: {
            saturdayLatitude: lat.toFixed(7),
            saturdayLongitude: lng.toFixed(7),
            saturdayGeoAccuracy: acc.toFixed(3),
            saturdayGeoLocation: resolvedAddress,
            updatedAt: new Date().toISOString(),
          },
        }
      );

      await sock.sendMessage(from, {
        text:
          `📍 *Saturday Location Updated via GPS Pin!* ✅\n\n` +
          `• *Location:* ${resolvedAddress}\n` +
          `• *Coordinates:* ${lat.toFixed(6)}, ${lng.toFixed(6)}\n\n` +
          `Saturday punches will use this pin instead of the office.\n\n` +
          `💡 _To use this for daily WFH instead, reply *home loc on*_\n\n` +
          `👉 Reply *status* to view your card`,
      });
      return;
    }

    // Default: Save as Home Location for WFH
    await db.collection('employees').updateOne(
      { employeeId: matchedEmp.employeeId },
      {
        $set: {
          homeLatitude: lat.toFixed(7),
          homeLongitude: lng.toFixed(7),
          homeGeoAccuracy: acc.toFixed(3),
          homeGeoLocation: resolvedAddress,
          updatedAt: new Date().toISOString(),
        },
      }
    );

    await sock.sendMessage(from, {
      text:
        `📍 *Location Pin Received & Saved!* 🏠✅\n\n` +
        `• *Saved Location:* ${resolvedAddress}\n` +
        `• *Coordinates:* ${lat.toFixed(6)}, ${lng.toFixed(6)}\n\n` +
        `👉 Reply *home loc on* to start punching from this location (WFH mode)\n` +
        `👉 Or reply *sat on* to enable Saturday auto-punch from this pin`,
    });
    return;
  }

  // 3. HELP / MENU
  if (cmd === 'help' || cmd === 'menu' || cmd === 'commands' || cmd === 'cmd' || cmd === 'hi' || cmd === 'hello') {
    const userLine = matchedEmp
      ? `👤 *${matchedEmp.name}* | ${isSuperAdmin ? '🛡️ *Super Admin*' : `Auto-Pilot: ${matchedEmp.schedule.active && matchedEmp.status === 'ACTIVE' ? '🟢' : '⏸️'}`}`
      : `🔒 *Not linked*`;

    const adminSection = isSuperAdmin
      ? `\n\n🛡️ *Super Admin Fleet Commands:*\n` +
      `• *fleet* – Fleet status & live counts\n` +
      `• *subs* – Subscriptions & MRR breakdown\n` +
      `• *stats* – 11 PM attendance summary\n` +
      `• *pending in* – Employees who missed check-in\n` +
      `• *pending out* – Employees who missed check-out\n` +
      `• *checkin all* – Check-In all pending employees\n` +
      `• *checkout all* – Check-Out all pending employees\n` +
      `• *refresh all* – Refresh sliding tokens for all\n` +
      `• *sync holidays* – Pull latest calendar from HROne\n` +
      `• *admin errors* – View recent punch/system errors\n` +
      `• *admin activate <id> [99|149]* – Activate sub\n` +
      `• *admin comp <id>* – Grant lifetime VIP pass\n` +
      `• *broadcast <msg>* – Announce to all employees\n` +
      `• *pin qr [all|active]* – Send & pin Slice QR in chats\n` +
      `• *autopilot on all* / *off all* – Fleet toggle`
      : '';

    const helpMsg =
      `📋 *HROne Commands*\n` +
      `${userLine}\n\n` +
      `• *in* / *out* – Punch attendance\n` +
      `• *status* – Today's punches\n` +
      `• *sub* / *plan* / *pay* – Plans & Slice Payment QR\n` +
      `• *home loc on* / *off* – WFH location pin toggle (Pro)\n` +
      `• *home loc* – View current home location\n` +
      `• *pause* / *resume* – Auto-pilot\n` +
      `• *sat on* / *sat off* – Saturday auto-punch\n` +
      `• *sat loc* – View/update Saturday location\n` +
      `• *regularize* – Absent days (Pro)\n` +
      `• *logs* – Recent punches\n` +
      `• *refresh* – Extend session\n` +
      `• *login* – Link account` +
      adminSection +
      `\n\n👉 Reply with any command (e.g. *status*, *in*, *out*${isSuperAdmin ? ', *fleet*' : ''})`;

    await sock.sendMessage(from, { text: helpMsg });
    return;
  }

  // 3a. SUBSCRIPTION / PLAN / PAY / QR COMMAND (Works for linked & unlinked users; always sends Slice QR image)
  if (
    cmd === 'sub' ||
    cmd === 'subscription' ||
    cmd === 'plan' ||
    cmd === 'plans' ||
    cmd === 'pricing' ||
    cmd === 'pay' ||
    cmd === 'qr' ||
    cmd === 'upi' ||
    cmd === 'scanner' ||
    cmd === 'upgrade' ||
    cmd === 'renew'
  ) {
    const settings = await getSubscriptionSettings();
    const upiId = settings.upiId || PAYMENT_CONFIG.upiId;
    const subMsg = matchedEmp
      ? formatSubscriptionMessage(matchedEmp, upiId)
      : `💳 *HROne Attendance Pro Plans & Payment*\n━━━━━━━━━━━━━━━━━━━━\n\n` +
        formatPaymentSection(null, upiId) +
        `\n\n👉 _Haven't linked your account yet? Reply *login* anytime._`;
    await sendWhatsAppNotification(subMsg, from, { includeQr: true });
    return;
  }

  // PRIVACY GUARD: If sender is unlinked, trigger interactive login
  if (!matchedEmp) {
    pendingLogins.set(from, { step: 'AWAITING_USERNAME', timestamp: Date.now() });
    await sock.sendMessage(from, {
      text: `👋 Send your *HROne Employee Code* (e.g. *E1885*) to link your account:`,
    });
    return;
  }

  // 3b. SUPER ADMIN FLEET COMMANDS (Aditya Upadhyay)
  if (isSuperAdmin && (cmd === 'fleet' || cmd === 'admin' || cmd === 'admin status' || cmd === 'fleet status')) {
    const db = await getDatabase();
    const istTime = getISTPunchTime();
    const todayStr = istTime.split('T')[0];
    const allEmps = await getAllEmployees();
    const active = allEmps.filter((e) => e.status === 'ACTIVE' && e.schedule.active);

    const checkedInCount = active.filter(
      (e) => e.todayPunch?.date === todayStr && e.todayPunch.checkInStatus === 'SUCCESS'
    ).length;

    const checkedOutCount = active.filter(
      (e) => e.todayPunch?.date === todayStr && e.todayPunch.checkOutStatus === 'SUCCESS'
    ).length;

    const errorsCount = await db.collection('punch_logs').countDocuments({
      $or: [
        { punchTime: { $regex: `^${todayStr}` } },
        { executedAt: { $gte: new Date(`${todayStr}T00:00:00.000Z`).toISOString() } },
      ],
      success: false,
    });

    const holidayCheck = await isHolidayToday(undefined, todayStr);
    const holidayLine = holidayCheck.isHoliday ? `• 🌴 *Holiday Today:* ${holidayCheck.holidayName}\n` : '';

    const text =
      `🛡️ *Super Admin Fleet Console* 🚀\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `👥 Active Employees: *${active.length}*\n` +
      `🟢 Checked In Today: *${checkedInCount}* / ${active.length}\n` +
      `🔴 Checked Out Today: *${checkedOutCount}* / ${active.length}\n` +
      `⏳ Pending Check-In: *${active.length - checkedInCount}*\n` +
      `⏳ Pending Check-Out: *${active.length - checkedOutCount}*\n` +
      `⚠️ Punch Errors Today: *${errorsCount}*\n` +
      holidayLine +
      `\n🔔 *Notification Subscriptions:* Active for Aditya Upadhyay\n` +
      `• Holiday Alerts: ✅ ON\n` +
      `• Punch Error Alerts: ✅ ON\n` +
      `• Token Refresh Failures: ✅ ON\n` +
      `• Worker Health Alerts: ✅ ON\n\n` +
      `👉 Commands: *checkin all*, *checkout all*, *admin errors*, *holidays*`;

    await sock.sendMessage(from, { text });
    return;
  }

  // 3b-1. SUPER ADMIN: SUBSCRIPTION STATUS BREAKDOWN & MRR
  if (isSuperAdmin && (cmd === 'subs' || cmd === 'admin subs' || cmd === 'admin subscriptions' || cmd === 'subscriptions')) {
    const allEmps = await getAllEmployees();
    let proCount = 0;
    let basicCount = 0;
    let trialCount = 0;
    let expiredCount = 0;
    let compedCount = 0;

    for (const emp of allEmps) {
      const sub = resolveSubscription(emp);
      if (sub.isComped) compedCount++;
      else if (sub.status === 'TRIAL') trialCount++;
      else if (sub.status === 'EXPIRED') expiredCount++;
      else if (sub.plan === 'PRO_149') proCount++;
      else if (sub.plan === 'BASIC_99') basicCount++;
    }

    const payingUsers = proCount + basicCount;
    const mrr = proCount * 149 + basicCount * 99;

    const enforced = isSubscriptionEnforced();
    const modeBadge = enforced ? '🟢 *ACTIVE (Enforcing Plans)*' : '⏸️ *DEACTIVATED (Free Mode for All)*';

    const msg =
      `💳 *Fleet Subscription Console* 📊\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `⚙️ *System Mode:* ${modeBadge}\n` +
      `👥 Total Employees: *${allEmps.length}*\n` +
      `💰 Monthly Run Rate (MRR): *₹${mrr.toLocaleString('en-IN')}*\n` +
      `💳 Paid Subscribers: *${payingUsers}*\n\n` +
      `📦 *Breakdown:*\n` +
      `• ⭐ Pro 3 Months (₹149): *${proCount}*\n` +
      `• ⭐ Pro 1 Month (₹99): *${basicCount}*\n` +
      `• ⏳ Active Free Trial: *${trialCount}*\n` +
      `• 🔴 Expired: *${expiredCount}*\n` +
      `• 👑 Lifetime Free / VIP: *${compedCount}*\n\n` +
      `👉 *Admin Controls:*\n` +
      `• *Toggle via UI:* Open the "Plans" modal on the dashboard\n` +
      `• *admin activate <id> [99|149] [days]* – Activate sub\n` +
      `• *admin comp <id>* – Grant lifetime VIP pass`;

    await sock.sendMessage(from, { text: msg });
    return;
  }

  // 3b-2. SUPER ADMIN: ACTIVATE EMPLOYEE SUBSCRIPTION
  if (isSuperAdmin && (cmd.startsWith('admin activate') || cmd.startsWith('activate '))) {
    const parts = commandText.trim().split(/\s+/);
    const offset = cmd.startsWith('admin activate') ? 2 : 1;
    const targetIdStr = parts[offset];
    const planArg = parts[offset + 1];
    const daysArg = parts[offset + 2];

    if (!targetIdStr) {
      await sock.sendMessage(from, {
        text: `⚠️ *Usage:* admin activate <employeeId|phone|name> [99|149] [days]\n_Example: admin activate 102 149 30_`,
      });
      return;
    }

    const allEmps = await getAllEmployees();
    const target = allEmps.find(
      (e) =>
        e.employeeId.toString() === targetIdStr ||
        e.whatsappLid === targetIdStr ||
        (e.whatsappJid && e.whatsappJid.includes(targetIdStr)) ||
        (e.mobileNumber && e.mobileNumber.includes(targetIdStr)) ||
        (e.username && e.username.includes(targetIdStr)) ||
        e.name.toLowerCase().includes(targetIdStr.toLowerCase())
    );

    if (!target) {
      await sock.sendMessage(from, { text: `❌ Employee matching "${targetIdStr}" not found.` });
      return;
    }

    const planDef = resolvePlan(planArg);
    const plan = planDef.id as any;
    const days = parseInt(daysArg || String(planDef.durationDays), 10) || planDef.durationDays;
    const validUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    const amount = planDef.price;

    const db = await getDatabase();
    await db.collection('employees').updateOne(
      { employeeId: target.employeeId },
      {
        $set: {
          subscription: {
            plan,
            status: 'ACTIVE',
            validUntil,
            activatedAt: new Date().toISOString(),
            amountPaid: amount,
            isComped: false,
          },
          updatedAt: new Date().toISOString(),
        },
      }
    );

    await sock.sendMessage(from, {
      text:
        `✅ *Subscription Activated!* 🎉\n━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 *Employee:* ${target.name} (${target.employeeId})\n` +
        `📦 *Plan:* ${planDef.name} (₹${planDef.price} / ${planDef.durationLabel})\n` +
        `📅 *Duration:* ${days} days\n` +
        `⏳ *Valid Until:* ${new Date(validUntil).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`,
    });

    const empRecipient =
      target.whatsappLid ||
      target.whatsappJid ||
      (target.mobileNumber ? `${target.mobileNumber.replace(/\D/g, '')}@s.whatsapp.net` : null);
    if (empRecipient) {
      try {
        await sock.sendMessage(empRecipient, {
          text:
            `🎉 *Your Attendance Subscription is Activated!* 🚀\n━━━━━━━━━━━━━━━━━━━━\n` +
            `• *Plan:* ${planDef.name} (₹${planDef.price} / ${planDef.durationLabel})\n` +
            `• *Valid Until:* ${new Date(validUntil).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}\n\n` +
            `Thank you for your payment! All features are unlocked.\n👉 Reply *sub* or *status* anytime.`,
        });
      } catch (err) {
        console.error('Failed to send sub activation notice to employee:', err);
      }
    }
    return;
  }

  // 3b-3. SUPER ADMIN: COMP / VIP LIFETIME ACCESS
  if (isSuperAdmin && (cmd.startsWith('admin comp') || cmd.startsWith('admin vip') || cmd.startsWith('comp '))) {
    const parts = commandText.trim().split(/\s+/);
    const offset = cmd.startsWith('admin comp') || cmd.startsWith('admin vip') ? 2 : 1;
    const targetIdStr = parts[offset];

    if (!targetIdStr) {
      await sock.sendMessage(from, {
        text: `⚠️ *Usage:* admin comp <employeeId|phone|name>\n_Example: admin comp 102_`,
      });
      return;
    }

    const allEmps = await getAllEmployees();
    const target = allEmps.find(
      (e) =>
        e.employeeId.toString() === targetIdStr ||
        e.whatsappLid === targetIdStr ||
        (e.whatsappJid && e.whatsappJid.includes(targetIdStr)) ||
        (e.mobileNumber && e.mobileNumber.includes(targetIdStr)) ||
        (e.username && e.username.includes(targetIdStr)) ||
        e.name.toLowerCase().includes(targetIdStr.toLowerCase())
    );

    if (!target) {
      await sock.sendMessage(from, { text: `❌ Employee matching "${targetIdStr}" not found.` });
      return;
    }

    const db = await getDatabase();
    await db.collection('employees').updateOne(
      { employeeId: target.employeeId },
      {
        $set: {
          subscription: {
            plan: 'PRO_149',
            status: 'LIFETIME_FREE',
            validUntil: '2099-12-31T23:59:59.000Z',
            activatedAt: new Date().toISOString(),
            amountPaid: 0,
            isComped: true,
          },
          updatedAt: new Date().toISOString(),
        },
      }
    );

    await sock.sendMessage(from, {
      text: `👑 *VIP Lifetime Free Access Granted!*\n\n${target.name} (${target.employeeId}) has been granted permanent lifetime access to the Pro tier.`,
    });
    return;
  }

  // 3b-4. SUPER ADMIN: APPROVE PAYMENT BY UTR, PAYMENT ID, OR EMPLOYEE ID
  if (isSuperAdmin && (cmd.startsWith('admin approve') || cmd.startsWith('approve '))) {
    const parts = commandText.trim().split(/\s+/);
    const offset = cmd.startsWith('admin approve') ? 2 : 1;
    const tokenArg = parts[offset]?.trim();

    if (!tokenArg) {
      await sock.sendMessage(from, {
        text: `⚠️ *Usage:* admin approve <UTR | Payment ID | Emp ID>\n_Example: admin approve 432198765432_`,
      });
      return;
    }

    const db = await getDatabase();
    let payment = await db.collection('subscription_payments').findOne({ utr: tokenArg });

    if (!payment && ObjectId.isValid(tokenArg)) {
      payment = await db.collection('subscription_payments').findOne({ _id: new ObjectId(tokenArg) });
    }

    if (!payment && /^\d+$/.test(tokenArg)) {
      payment = await db
        .collection('subscription_payments')
        .find({ employeeId: Number(tokenArg), status: 'PENDING' })
        .sort({ createdAt: -1 })
        .limit(1)
        .next();
    }

    if (!payment) {
      await sock.sendMessage(from, { text: `❌ No payment found matching: *${tokenArg}*` });
      return;
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const planDef = resolvePlan(payment.plan || payment.amount);
    const durationDays = planDef.durationDays;
    const validUntil = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000).toISOString();
    const plan = planDef.id;

    await db.collection('subscription_payments').updateOne(
      { _id: payment._id },
      { $set: { status: 'APPROVED', verifiedAt: nowIso, verifiedBy: 'Super Admin WhatsApp', updatedAt: nowIso } }
    );

    const allEmps = await getAllEmployees();
    const targetEmp = allEmps.find(
      (e) =>
        (payment.employeeId && e.employeeId === payment.employeeId) ||
        e.name.toLowerCase() === (payment.employeeName || '').toLowerCase()
    );

    if (targetEmp) {
      await db.collection('employees').updateOne(
        { employeeId: targetEmp.employeeId },
        {
          $set: {
            subscription: {
              plan,
              status: 'ACTIVE',
              validUntil,
              activatedAt: nowIso,
              amountPaid: payment.amount || planDef.price,
              isComped: false,
            },
            updatedAt: nowIso,
          },
        }
      );

      // Notify employee
      const recipient = resolveWhatsAppRecipient(targetEmp);
      if (recipient) {
        const planName = `${planDef.name} (₹${planDef.price} / ${planDef.durationLabel})`;
        const expiryFormatted = new Date(validUntil).toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        });
        await sock.sendMessage(recipient, {
          text:
            `✅ *Payment Approved — Subscription Active!* 🎉\n━━━━━━━━━━━━━━━━━━━━\n` +
            `• *Plan:* ${planName}\n` +
            `• *Valid Until:* ${expiryFormatted}\n\n` +
            `All attendance features are active and verified. Thank you for your payment!`,
        });
      }
    }

    await sock.sendMessage(from, {
      text: `✅ *Payment Approved!* 💰\n━━━━━━━━━━━━━━━━━━━━\n• Ref: *${payment.utr || String(payment._id)}*\n• Employee: *${targetEmp ? targetEmp.name : payment.employeeName}*\n• Plan: *${planDef.name} (₹${planDef.price} / ${planDef.durationLabel})*\n• Duration: *${durationDays} Days*`,
    });
    return;
  }

  // 3c. SUPER ADMIN: BATCH CHECK-IN ALL
  if (isSuperAdmin && (cmd === 'checkin all' || cmd === 'punch in all' || cmd === 'admin checkin all' || cmd === 'check in all')) {
    await sock.sendMessage(from, { text: `⏳ *Super Admin Action:* Triggering Check-In for all pending employees...` });
    const allEmps = await getAllEmployees();
    const active = allEmps.filter((e) => e.status === 'ACTIVE' && e.schedule.active);
    const todayStr = getISTPunchTime().split('T')[0];
    const pending = active.filter((e) => e.todayPunch?.date !== todayStr || e.todayPunch?.checkInStatus !== 'SUCCESS');

    if (pending.length === 0) {
      await sock.sendMessage(from, { text: `✅ All active employees are already checked in for today!` });
      return;
    }

    let ok = 0;
    let fail = 0;
    for (const emp of pending) {
      const res = await executePunch(emp, 'CHECK_IN', 'MANUAL');
      if (res.success) ok++;
      else fail++;
      await new Promise((r) => setTimeout(r, 400));
    }

    await sock.sendMessage(from, {
      text: `✅ *Batch Check-In Complete*\n━━━━━━━━━━━━━━━━━━━━\n• Succeeded: *${ok}*\n• Failed: *${fail}*\n• Total Pending: *${pending.length}*`,
    });
    return;
  }

  // 3d. SUPER ADMIN: BATCH CHECK-OUT ALL
  if (isSuperAdmin && (cmd === 'checkout all' || cmd === 'punch out all' || cmd === 'admin checkout all' || cmd === 'check out all')) {
    await sock.sendMessage(from, { text: `⏳ *Super Admin Action:* Triggering Check-Out for all pending employees...` });
    const allEmps = await getAllEmployees();
    const active = allEmps.filter((e) => e.status === 'ACTIVE' && e.schedule.active);
    const todayStr = getISTPunchTime().split('T')[0];
    const pending = active.filter((e) => e.todayPunch?.date !== todayStr || e.todayPunch?.checkOutStatus !== 'SUCCESS');

    if (pending.length === 0) {
      await sock.sendMessage(from, { text: `✅ All active employees are already checked out for today!` });
      return;
    }

    let ok = 0;
    let fail = 0;
    for (const emp of pending) {
      const res = await executePunch(emp, 'CHECK_OUT', 'MANUAL');
      if (res.success) ok++;
      else fail++;
      await new Promise((r) => setTimeout(r, 400));
    }

    await sock.sendMessage(from, {
      text: `✅ *Batch Check-Out Complete*\n━━━━━━━━━━━━━━━━━━━━\n• Succeeded: *${ok}*\n• Failed: *${fail}*\n• Total Pending: *${pending.length}*`,
    });
    return;
  }

  // 3e. SUPER ADMIN: ERRORS QUERY
  if (isSuperAdmin && (cmd === 'admin errors' || cmd === 'errors' || cmd === 'error')) {
    const db = await getDatabase();
    const istTime = getISTPunchTime();
    const todayStr = istTime.split('T')[0];

    const recentErrors = await db
      .collection('punch_logs')
      .find({
        $or: [
          { punchTime: { $regex: `^${todayStr}` } },
          { executedAt: { $gte: new Date(`${todayStr}T00:00:00.000Z`).toISOString() } },
        ],
        success: false,
      })
      .sort({ executedAt: -1 })
      .limit(5)
      .toArray();

    if (recentErrors.length === 0) {
      await sock.sendMessage(from, {
        text: `✅ *No Errors Today!* (${todayStr})\n\nAll punches executed cleanly without failures.`,
      });
      return;
    }

    let errorMsg = `⚠️ *Recent Errors Today* (${todayStr})\n━━━━━━━━━━━━━━━━━━━━\n\n`;
    recentErrors.forEach((errLog, idx) => {
      errorMsg += `${idx + 1}. *${errLog.employeeName}* (ID: ${errLog.employeeId})\n`;
      errorMsg += `• Action: *${errLog.punchType}*\n`;
      errorMsg += `• Error: ${errLog.error || 'Server rejected punch'}\n`;
      errorMsg += `• Time: ${formatISTDisplay(errLog.punchTime || errLog.executedAt)}\n\n`;
    });

    await sock.sendMessage(from, { text: errorMsg.trim() });
    return;
  }

  // 3f. UPCOMING HOLIDAYS QUERY (Deduplicated distinct company-wide list)
  if (cmd === 'admin holidays' || cmd === 'holidays' || cmd === 'holiday' || cmd === 'holiday list') {
    const db = await getDatabase();
    const istTime = getISTPunchTime();
    const todayStr = istTime.split('T')[0];
    const currentYear = new Date().getFullYear();

    const upcoming = await db
      .collection('holidays')
      .aggregate([
        {
          $match: {
            year: currentYear,
            date: { $gte: todayStr },
            isRestrictedHoliday: { $ne: true },
          },
        },
        {
          $group: {
            _id: '$date',
            holidayName: { $first: '$holidayName' },
            date: { $first: '$date' },
            isNationalHoliday: { $first: '$isNationalHoliday' },
          },
        },
        { $sort: { date: 1 } },
        { $limit: 10 },
      ])
      .toArray();

    if (upcoming.length === 0) {
      await sock.sendMessage(from, {
        text: `🌴 *Holiday Calendar*\n\nNo upcoming official holidays found in database for ${currentYear}.`,
      });
      return;
    }

    let msg = `🌴 *Upcoming Official Holidays* (${currentYear})\n━━━━━━━━━━━━━━━━━━━━\n\n`;
    upcoming.forEach((h, idx) => {
      const dayName = new Intl.DateTimeFormat('en-US', {
        weekday: 'short',
        timeZone: 'Asia/Kolkata',
      }).format(new Date(`${h.date}T12:00:00+05:30`));
      const nationalBadge = h.isNationalHoliday ? ' 🇮🇳 *(National)*' : '';
      msg += `${idx + 1}. *${h.holidayName}*${nationalBadge}\n📅 ${h.date} (${dayName})\n\n`;
    });
    msg += `Automated check-ins and check-outs will automatically pause on these dates.`;

    await sock.sendMessage(from, { text: msg.trim() });
    return;
  }

  // 3g. SUPER ADMIN: DAILY ATTENDANCE SUMMARY (11 PM Recap on demand)
  if (isSuperAdmin && (cmd === 'stats' || cmd === 'summary' || cmd === 'daily summary' || cmd === 'admin stats' || cmd === 'recap')) {
    const { text } = await generateDailyAttendanceSummary();
    await sock.sendMessage(from, { text });
    return;
  }

  // 3h. SUPER ADMIN: PENDING CHECK-IN LIST
  if (isSuperAdmin && (cmd === 'pending in' || cmd === 'who is pending in' || cmd === 'missed in' || cmd === 'pending checkin')) {
    const allEmps = await getAllEmployees();
    const active = allEmps.filter((e) => e.status === 'ACTIVE' && e.schedule.active);
    const todayStr = getISTPunchTime().split('T')[0];
    const pending = active.filter((e) => e.todayPunch?.date !== todayStr || e.todayPunch?.checkInStatus !== 'SUCCESS');

    if (pending.length === 0) {
      await sock.sendMessage(from, {
        text: `✅ *Check-In Status:*\n\nAll ${active.length} active employees have successfully checked in for today!`,
      });
      return;
    }

    let msg = `⏳ *Employees Pending Check-In* (${pending.length}/${active.length})\n━━━━━━━━━━━━━━━━━━━━\n\n`;
    pending.forEach((e, idx) => {
      msg += `${idx + 1}. *${e.name}* (ID: ${e.employeeId})\n`;
      msg += `• Planned: ${e.todayPunch?.plannedCheckIn || 'Pending assignment'}\n`;
      msg += `• Mobile: ${e.mobileNumber || e.username || 'N/A'}\n\n`;
    });
    msg += `👉 Reply *checkin all* to punch them all in now.`;

    await sock.sendMessage(from, { text: msg.trim() });
    return;
  }

  // 3i. SUPER ADMIN: PENDING CHECK-OUT LIST
  if (isSuperAdmin && (cmd === 'pending out' || cmd === 'who is pending out' || cmd === 'missed out' || cmd === 'pending checkout')) {
    const allEmps = await getAllEmployees();
    const active = allEmps.filter((e) => e.status === 'ACTIVE' && e.schedule.active);
    const todayStr = getISTPunchTime().split('T')[0];
    const pending = active.filter((e) => e.todayPunch?.date !== todayStr || e.todayPunch?.checkOutStatus !== 'SUCCESS');

    if (pending.length === 0) {
      await sock.sendMessage(from, {
        text: `✅ *Check-Out Status:*\n\nAll ${active.length} active employees have successfully checked out for today!`,
      });
      return;
    }

    let msg = `⏳ *Employees Pending Check-Out* (${pending.length}/${active.length})\n━━━━━━━━━━━━━━━━━━━━\n\n`;
    pending.forEach((e, idx) => {
      msg += `${idx + 1}. *${e.name}* (ID: ${e.employeeId})\n`;
      msg += `• In Status: ${e.todayPunch?.checkInStatus === 'SUCCESS' ? '🟢 Checked In' : '⚪ Not Checked In'}\n`;
      msg += `• Planned Out: ${e.todayPunch?.plannedCheckOut || 'Pending assignment'}\n\n`;
    });
    msg += `👉 Reply *checkout all* to punch them all out now.`;

    await sock.sendMessage(from, { text: msg.trim() });
    return;
  }

  // 3j. SUPER ADMIN: SYNC HOLIDAYS FROM HRONE
  if (isSuperAdmin && (cmd === 'sync holidays' || cmd === 'admin sync holidays' || cmd === 'refresh holidays')) {
    await sock.sendMessage(from, {
      text: `🔄 *Super Admin Action:* Syncing official holiday calendars from HROne cloud API...`,
    });
    const allEmps = await getAllEmployees();
    const active = allEmps.filter((e) => e.status === 'ACTIVE');
    const res = await syncAllActiveEmployeesHolidays(active);
    await sock.sendMessage(from, {
      text: `✅ *Holiday Sync Complete*\n━━━━━━━━━━━━━━━━━━━━\n• Synced Records: *${res.totalSynced}*\n• Employees Processed: *${active.length}*${res.errors.length ? `\n• Errors: ${res.errors.length}` : ''}\n\n👉 Send *holidays* to view the updated list.`,
    });
    return;
  }

  // 3k. SUPER ADMIN: REFRESH ALL TOKENS
  if (isSuperAdmin && (cmd === 'refresh all' || cmd === 'admin refresh all' || cmd === 'refresh fleet')) {
    await sock.sendMessage(from, {
      text: `🔄 *Super Admin Action:* Refreshing sliding session tokens for all active employees...`,
    });
    const allEmps = await getAllEmployees();
    const active = allEmps.filter((e) => e.status === 'ACTIVE');
    let ok = 0;
    let fail = 0;
    for (const emp of active) {
      const res = await refreshHROneToken(emp);
      if (res.success) ok++;
      else fail++;
      await new Promise((r) => setTimeout(r, 200));
    }
    await sock.sendMessage(from, {
      text: `✅ *Fleet Token Refresh Complete*\n━━━━━━━━━━━━━━━━━━━━\n• Succeeded: *${ok}*\n• Failed: *${fail}*\n• Total Active: *${active.length}*`,
    });
    return;
  }

  // 3l. SUPER ADMIN: FLEET AUTOPILOT TOGGLE
  if (
    isSuperAdmin &&
    (cmd === 'autopilot on all' ||
      cmd === 'autopilot resume all' ||
      cmd === 'autopilot off all' ||
      cmd === 'autopilot pause all')
  ) {
    const activate = cmd.includes('on') || cmd.includes('resume');
    const db = await getDatabase();
    const res = await db.collection('employees').updateMany(
      { status: 'ACTIVE' },
      { $set: { 'schedule.active': activate, updatedAt: new Date().toISOString() } }
    );
    await sock.sendMessage(from, {
      text: `${activate ? '🟢' : '⏸️'} *Fleet Autopilot Updated*\n━━━━━━━━━━━━━━━━━━━━\nAutopilot has been *${activate ? 'RESUMED' : 'PAUSED'}* for all *${res.modifiedCount}* active employees.`,
    });
    return;
  }

  // 3m. SUPER ADMIN: SEND / PIN PAYMENT QR TO ALL OR TEST NUMBER
  if (
    isSuperAdmin &&
    (cmd === 'pin qr' ||
      cmd.startsWith('pin qr ') ||
      cmd === 'admin pin qr' ||
      cmd.startsWith('admin pin qr ') ||
      cmd === 'admin send qr' ||
      cmd.startsWith('admin send qr ') ||
      cmd === 'broadcast qr' ||
      cmd.startsWith('broadcast qr '))
  ) {
    const settings = await getSubscriptionSettings();
    const upiId = settings.upiId || PAYMENT_CONFIG.upiId;
    const rawArgs = commandText.replace(/^(admin\s+)?(pin\s+qr|send\s+qr|broadcast\s+qr)\s*/i, '').trim();
    const tokens = rawArgs.split(/\s+/).filter(Boolean);

    let mode: 'all' | 'active' | 'test' = 'all';
    let testNum = '';
    let customNote = rawArgs;

    if (tokens[0]?.toLowerCase() === 'active') {
      mode = 'active';
      customNote = tokens.slice(1).join(' ');
    } else if (tokens[0]?.toLowerCase() === 'all') {
      mode = 'all';
      customNote = tokens.slice(1).join(' ');
    } else if (tokens[0]?.toLowerCase() === 'test' && tokens[1]) {
      mode = 'test';
      testNum = tokens[1];
      customNote = tokens.slice(2).join(' ');
    }

    const recipients: BroadcastRecipient[] = [];
    if (mode === 'test') {
      const digits = testNum.replace(/\D/g, '');
      const jid = testNum.includes('@')
        ? testNum
        : digits.length === 10
        ? `91${digits}@s.whatsapp.net`
        : `${digits}@s.whatsapp.net`;
      recipients.push({ employeeId: 'TEST', name: `Test (${testNum})`, jid });
    } else {
      const allEmps = await getAllEmployees();
      const targetEmps =
        mode === 'active'
          ? allEmps.filter((e) => e.status === 'ACTIVE' && e.schedule.active)
          : allEmps.filter((e) => e.status === 'ACTIVE');

      const seen = new Set<string>();
      for (const emp of targetEmps) {
        const jid = resolveWhatsAppRecipient(emp);
        if (jid && !seen.has(jid)) {
          seen.add(jid);
          recipients.push({
            employeeId: String(emp.employeeId),
            name: emp.name,
            jid,
            phoneJid: emp.mobileNumber ? `${emp.mobileNumber.replace(/\D/g, '')}@s.whatsapp.net` : undefined,
          });
        }
      }
    }

    if (recipients.length === 0) {
      await sock.sendMessage(from, { text: `⚠️ No reachable WhatsApp recipients found.` });
      return;
    }

    const defaultHeader = `💳 *HROne Official Payment QR & Plans (Pinned)* 📌\n━━━━━━━━━━━━━━━━━━━━`;
    const caption =
      (customNote ? `${defaultHeader}\n${customNote}\n\n` : `${defaultHeader}\n\n`) +
      formatPaymentSection(null, upiId);

    await sock.sendMessage(from, {
      text:
        `📌 *Dispatching & Pinning Slice QR Code...*\n` +
        `• Audience: *${recipients.length}* (${mode.toUpperCase()})\n` +
        `• Pin Duration: *30 Days* in every chat`,
    });

    const { sentCount, failedCount, results } = await sendBroadcast(
      caption,
      recipients,
      undefined,
      { includeQr: true, pinMessage: true }
    );

    try {
      const db = await getDatabase();
      await db.collection('broadcasts').insertOne({
        message: caption,
        target: mode,
        includeQr: true,
        pinMessage: true,
        totalRecipients: recipients.length,
        sentCount,
        failedCount,
        status: 'COMPLETED',
        source: 'WHATSAPP_BOT_QR_PIN',
        senderEmployeeId: matchedEmp?.employeeId || 2357,
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        results,
      });
    } catch (dbErr) {
      console.warn('[Broadcast QR] Failed to log in DB:', dbErr);
    }

    await sock.sendMessage(from, {
      text:
        `✅ *QR Broadcast & Chat Pin Complete!* 📌\n━━━━━━━━━━━━━━━━━━━━\n` +
        `• 🟢 Sent & Pinned: *${sentCount}* / ${recipients.length}\n` +
        `• 🔴 Failed: *${failedCount}*`,
    });
    return;
  }

  // 3n. SUPER ADMIN: BROADCAST COMMAND
  if (
    isSuperAdmin &&
    (cmd.startsWith('broadcast') || cmd.startsWith('bc ') || cmd.startsWith('announce '))
  ) {
    let broadcastContent = commandText.replace(/^(broadcast|bc|announce)\s*/i, '').trim();

    if (!broadcastContent) {
      await sock.sendMessage(from, {
        text:
          `📢 *Super Admin Broadcast*\n━━━━━━━━━━━━━━━━━━━━\n\n` +
          `Send an announcement directly to employees on WhatsApp:\n\n` +
          `👉 *Usage:*\n` +
          `• *broadcast <your message>*\n  _Example: broadcast Team, tomorrow is a work-from-home day!_\n\n` +
          `• *broadcast active <your message>*\n  _Sends only to employees with active autopilot._`,
      });
      return;
    }

    const onlyActive = broadcastContent.toLowerCase().startsWith('active ');
    if (onlyActive) {
      broadcastContent = broadcastContent.replace(/^active\s+/i, '').trim();
    }

    const allEmps = await getAllEmployees();
    const targetEmployees = onlyActive
      ? allEmps.filter((e) => e.status === 'ACTIVE' && e.schedule.active)
      : allEmps.filter((e) => e.status === 'ACTIVE');

    const jidSet = new Set<string>();
    const recipients: BroadcastRecipient[] = [];

    for (const emp of targetEmployees) {
      const jid = resolveWhatsAppRecipient(emp);
      if (jid && !jidSet.has(jid)) {
        jidSet.add(jid);
        recipients.push({
          employeeId: String(emp.employeeId),
          name: emp.name,
          jid,
        });
      }
    }

    if (recipients.length === 0) {
      await sock.sendMessage(from, {
        text: `⚠️ No reachable WhatsApp contacts found among target employees.`,
      });
      return;
    }

    await sock.sendMessage(from, {
      text:
        `📢 *Super Admin Broadcast Initiated*\n━━━━━━━━━━━━━━━━━━━━\n` +
        `👥 Audience: *${recipients.length}* employees\n` +
        `⏳ Dispatching messages now...`,
    });

    const formattedAnnouncement =
      `📢 *ANNOUNCEMENT FROM MANAGEMENT* 📢\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${broadcastContent}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `_Sent by Nora Fatehi_`;

    const { sentCount, failedCount, results } = await sendBroadcast(formattedAnnouncement, recipients);

    // Save to MongoDB broadcasts collection for record keeping and web dashboard view
    try {
      const db = await getDatabase();
      await db.collection('broadcasts').insertOne({
        message: broadcastContent,
        target: onlyActive ? 'active' : 'all',
        totalRecipients: recipients.length,
        sentCount,
        failedCount,
        status: 'COMPLETED',
        source: 'WHATSAPP_BOT',
        senderEmployeeId: matchedEmp?.employeeId || 2357,
        senderName: 'Nora Fatehi',
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        results,
      });
    } catch (dbErr) {
      console.warn('[Broadcast] Failed to save record to DB:', dbErr);
    }

    await sock.sendMessage(from, {
      text:
        `✅ *Broadcast Complete!*\n━━━━━━━━━━━━━━━━━━━━\n` +
        `• 🟢 Delivered: *${sentCount}* / ${recipients.length}\n` +
        `• 🔴 Failed: *${failedCount}*\n` +
        `• 👥 Total Audience: *${recipients.length}* employees`,
    });
    return;
  }

  // 4. STATUS (Strictly for this sender only - Live HROne and MongoDB query)
  if (cmd === 'status' || cmd === 'today') {
    const db = await getDatabase();
    const istTime = getISTPunchTime();
    const todayStr = istTime.split('T')[0];

    // Query real live punch records from MongoDB for this employee today
    const todayLogs = await db
      .collection('punch_logs')
      .find({
        employeeId: matchedEmp.employeeId,
        $or: [
          { punchTime: { $regex: `^${todayStr}` } },
          { executedAt: { $gte: new Date(`${todayStr}T00:00:00.000Z`).toISOString() } },
        ],
        success: true,
      })
      .sort({ executedAt: 1 })
      .toArray();

    const inLog = todayLogs.find((l) => l.punchType === 'CHECK_IN');
    const outLog = todayLogs.find((l) => l.punchType === 'CHECK_OUT');

    const isTodayRecord = matchedEmp.todayPunch?.date === todayStr;
    const holidayCheck = await isHolidayToday(matchedEmp.employeeId, todayStr, matchedEmp);
    const dayOfWeek = new Date(`${todayStr}T12:00:00+05:30`).getDay();
    const workingDays = matchedEmp.schedule?.workingDays || [1, 2, 3, 4, 5];
    const isWorkingDay = workingDays.includes(dayOfWeek);

    const isAutoPilotOn = matchedEmp.status === 'ACTIVE' && Boolean(matchedEmp.schedule?.active);
    const checkInMin = matchedEmp.schedule?.checkInMin || DEFAULT_SCHEDULE_CONFIG.checkInMin;
    const checkInMax = matchedEmp.schedule?.checkInMax || DEFAULT_SCHEDULE_CONFIG.checkInMax;
    const checkOutMin = matchedEmp.schedule?.checkOutMin || DEFAULT_SCHEDULE_CONFIG.checkOutMin;
    const checkOutMax = matchedEmp.schedule?.checkOutMax || DEFAULT_SCHEDULE_CONFIG.checkOutMax;

    const plannedInDisplay =
      isTodayRecord && matchedEmp.todayPunch?.plannedCheckIn
        ? formatHHMMDisplay(matchedEmp.todayPunch.plannedCheckIn)
        : `${formatHHMMDisplay(checkInMin).replace(' IST', '')} – ${formatHHMMDisplay(checkInMax)}`;

    const plannedOutDisplay =
      isTodayRecord && matchedEmp.todayPunch?.plannedCheckOut
        ? formatHHMMDisplay(matchedEmp.todayPunch.plannedCheckOut)
        : `${formatHHMMDisplay(checkOutMin).replace(' IST', '')} – ${formatHHMMDisplay(checkOutMax)}`;

    let inStr = isAutoPilotOn ? `⏰ Scheduled: ${plannedInDisplay}` : '⏸️ Auto-Pilot Paused';
    if (holidayCheck.isHoliday) {
      inStr = `🌴 Holiday (${holidayCheck.holidayName})`;
    } else if (!isWorkingDay) {
      inStr = '🏖️ Weekly Off';
    } else if (inLog) {
      inStr = `✅ ${formatISTDisplay(inLog.punchTime || inLog.executedAt)}`;
    } else if (isTodayRecord && matchedEmp.todayPunch?.checkInStatus === 'SUCCESS' && matchedEmp.todayPunch.checkedInAt) {
      inStr = `✅ ${formatISTDisplay(matchedEmp.todayPunch.checkedInAt)}`;
    }

    let outStr = isAutoPilotOn ? `⏰ Scheduled: ${plannedOutDisplay}` : '⏸️ Auto-Pilot Paused';
    if (holidayCheck.isHoliday) {
      outStr = `🌴 Holiday (${holidayCheck.holidayName})`;
    } else if (!isWorkingDay) {
      outStr = '🏖️ Weekly Off';
    } else if (outLog) {
      outStr = `✅ ${formatISTDisplay(outLog.punchTime || outLog.executedAt)}`;
    } else if (isTodayRecord && matchedEmp.todayPunch?.checkOutStatus === 'SUCCESS' && matchedEmp.todayPunch.checkedOutAt) {
      outStr = `✅ ${formatISTDisplay(matchedEmp.todayPunch.checkedOutAt)}`;
    }

    const isSatEnabled = (matchedEmp.schedule?.workingDays || [1, 2, 3, 4, 5]).includes(6);
    const isSaturday = dayOfWeek === 6;

    const holidayLine = holidayCheck.isHoliday ? `• 🌴 Holiday: *${holidayCheck.holidayName}*\n` : '';
    let locLine = `Office: ${matchedEmp.geoLocation || 'Office'}\n`;
    if (matchedEmp.homeLocationEnabled && matchedEmp.homeGeoLocation) {
      locLine = `*WFH / Home Loc:* 🟢 *Active*\n📍 *Today's Punch Location:* *${matchedEmp.homeGeoLocation}*\n`;
    } else if (isSaturday && matchedEmp.saturdayGeoLocation) {
      locLine = `Today's Punch Location: *${matchedEmp.saturdayGeoLocation}* (Saturday Remote)\n`;
    } else if (isSatEnabled) {
      locLine += `Saturday Remote: ${matchedEmp.saturdayGeoLocation ? `*${matchedEmp.saturdayGeoLocation}*` : '⚠️ _Not set (share pin)_'}\n`;
    }

    const adminBadge = isSuperAdmin ? `🛡️ *Role:* Super Admin\n` : '';
    const statusMsg =
      `📊 *Status* (${todayStr})\n` +
      adminBadge +
      holidayLine +
      `• In: ${inStr}\n` +
      `• Out: ${outStr}\n` +
      `• Saturday Auto-Punch: ${isSatEnabled ? '🟢 Enabled' : '⚪ Disabled'}\n` +
      locLine +
      `\n👉 Reply *in* for Check-In, or *out* for Check-Out`;

    await sock.sendMessage(from, { text: statusMsg });
    return;
  }

  // 5. PUNCH IN (Strictly for this sender only - Live HROne API execution)
  if (cmd === 'punch in' || cmd === 'in' || cmd === 'check in' || cmd === 'checkin') {
    const res = await executePunch(matchedEmp, 'CHECK_IN', 'MANUAL');
    const loc = res.isHomeLocation
      ? `${res.location} (🏠 Home/WFH)`
      : res.location || matchedEmp.geoLocation || 'Office';
    const replyMsg = res.success
      ? `🌅 *Good morning ${matchedEmp.name}!* ☀️\n\n🟢 Checked In at *${formatISTDisplay(res.punchTime)}*\n📍 Location: *${loc}*\n\n👉 Reply *out* to Check-Out or *status* for card`
      : `🌅 *Good morning ${matchedEmp.name}!*\n\n❌ Check-In Failed: ${res.error || 'Cloud error'}\n📍 Location: *${loc}*\n\n👉 Reply *in* to retry or *status* for card`;
    await sock.sendMessage(from, { text: replyMsg });
    return;
  }

  // 6. PUNCH OUT (Strictly for this sender only - Live HROne API execution)
  if (cmd === 'punch out' || cmd === 'out' || cmd === 'check out' || cmd === 'checkout') {
    const res = await executePunch(matchedEmp, 'CHECK_OUT', 'MANUAL');
    const loc = res.isHomeLocation
      ? `${res.location} (🏠 Home/WFH)`
      : res.location || matchedEmp.geoLocation || 'Office';
    const replyMsg = res.success
      ? `🌆 *Good evening ${matchedEmp.name}!* 🌙\n\n🔴 Checked Out at *${formatISTDisplay(res.punchTime)}*\n📍 Location: *${loc}*\n\n👉 Reply *status* for summary or *logs* for history`
      : `🌆 *Good evening ${matchedEmp.name}!*\n\n❌ Check-Out Failed: ${res.error || 'Cloud error'}\n📍 Location: *${loc}*\n\n👉 Reply *out* to retry or *status* for card`;
    await sock.sendMessage(from, { text: replyMsg });
    return;
  }

  // 7. PAUSE AUTO-ATTENDANCE (Strictly for this sender only)
  if (
    cmd === 'pause' ||
    cmd === 'stop' ||
    cmd === 'off' ||
    cmd === 'leave' ||
    cmd === 'disable' ||
    cmd === 'pause today' ||
    cmd === 'pause attendance'
  ) {
    const db = await getDatabase();
    await db.collection('employees').updateOne(
      { employeeId: matchedEmp.employeeId },
      {
        $set: {
          status: 'PAUSED',
          'schedule.active': false,
          updatedAt: new Date().toISOString(),
        },
      }
    );

    const pauseMsg = `⏸️ Auto-pilot *paused* and you have to send resume again when needed.\n\n👉 Reply *resume* to turn back on or *in* / *out* to punch`;
    await sock.sendMessage(from, { text: pauseMsg });
    return;
  }

  // 8. RESUME AUTO-ATTENDANCE (Strictly for this sender only)
  if (
    cmd === 'resume' ||
    cmd === 'start' ||
    cmd === 'on' ||
    cmd === 'active' ||
    cmd === 'enable' ||
    cmd === 'unpause' ||
    cmd === 'resume attendance'
  ) {
    const db = await getDatabase();
    await db.collection('employees').updateOne(
      { employeeId: matchedEmp.employeeId },
      {
        $set: {
          status: 'ACTIVE',
          'schedule.active': true,
          updatedAt: new Date().toISOString(),
        },
      }
    );

    const resumeMsg = `▶️ Auto-pilot *resumed*.\n\n👉 Reply *status* to view scheduled times or *pause* to pause`;
    await sock.sendMessage(from, { text: resumeMsg });
    return;
  }

  // 8b. TOGGLE SATURDAY AUTO-ATTENDANCE (Strictly for this sender only)
  if (
    cmd === 'sat on' ||
    cmd === 'saturday on' ||
    cmd === 'enable sat' ||
    cmd === 'enable saturday' ||
    cmd === 'sat punch on'
  ) {
    const currentDays = matchedEmp.schedule?.workingDays || [1, 2, 3, 4, 5];
    const newDays = Array.from(new Set([...currentDays, 6])).sort();
    const db = await getDatabase();
    await db.collection('employees').updateOne(
      { employeeId: matchedEmp.employeeId },
      {
        $set: {
          'schedule.workingDays': newDays,
          updatedAt: new Date().toISOString(),
        },
      }
    );

    pendingSaturdayLocations.set(from, {
      employeeId: matchedEmp.employeeId,
      timestamp: Date.now(),
    });

    if (matchedEmp.saturdayGeoLocation) {
      const msg =
        `📅 *Saturday Auto-Punch: Enabled* for *${matchedEmp.name}*!\n\n` +
        `📍 *Current Saturday Location:*\n_${matchedEmp.saturdayGeoLocation}_\n\n` +
        `⚠️ *Requirement:* Saturday location *must not* be the office address.\n\n` +
        `👉 Share a *Location Pin (📎)* to update it, or reply *ok* to keep this location.`;
      await sock.sendMessage(from, { text: msg });
    } else {
      const msg =
        `📅 *Saturday Auto-Punch: Enabled* for *${matchedEmp.name}*!\n\n` +
        `⚠️ *Saturday Location Required:*\n` +
        `Saturday punches *must not* show the office address.\n\n` +
        `📍 *Please send your Saturday location now:*\n` +
        `• 📌 Tap *📎* (or *+* on iPhone) ➔ *Location* ➔ *Send your current location* (from home)\n\n` +
        `_(Note: Only WhatsApp GPS Pins are accepted; text addresses are disabled)_`;
      await sock.sendMessage(from, { text: msg });
    }
    return;
  }

  if (
    cmd === 'sat off' ||
    cmd === 'saturday off' ||
    cmd === 'disable sat' ||
    cmd === 'disable saturday' ||
    cmd === 'sat punch off'
  ) {
    pendingSaturdayLocations.delete(from);
    const currentDays = matchedEmp.schedule?.workingDays || [1, 2, 3, 4, 5];
    const newDays = currentDays.filter((d) => d !== 6);
    const db = await getDatabase();
    await db.collection('employees').updateOne(
      { employeeId: matchedEmp.employeeId },
      {
        $set: {
          'schedule.workingDays': newDays,
          updatedAt: new Date().toISOString(),
        },
      }
    );
    const msg = `📅 *Saturday Auto-Punch: Disabled* for *${matchedEmp.name}*.\n\nAttendance will skip Saturdays (Mon–Fri only).\n\n👉 Reply *sat on* to enable or *status* for today's summary`;
    await sock.sendMessage(from, { text: msg });
    return;
  }

  // 8c. VIEW OR SET SATURDAY LOCATION DIRECTLY
  if (cmd === 'sat loc' || cmd === 'sat location' || cmd.startsWith('sat loc ') || cmd.startsWith('sat location ')) {
    const rawLoc = commandText.replace(/^sat\s+(location|loc)\s*/i, '').trim();
    if (!rawLoc) {
      if (matchedEmp.saturdayGeoLocation) {
        await sock.sendMessage(from, {
          text:
            `📍 *Saturday Location for ${matchedEmp.name}:*\n_${matchedEmp.saturdayGeoLocation}_\n\n` +
            `• GPS: ${matchedEmp.saturdayLatitude || 'Auto'}, ${matchedEmp.saturdayLongitude || 'Auto'}\n\n` +
            `👉 Share a *Location Pin 📎* to update.`,
        });
      } else {
        pendingSaturdayLocations.set(from, { employeeId: matchedEmp.employeeId, timestamp: Date.now() });
        await sock.sendMessage(from, {
          text:
            `📍 *No Saturday location set yet for ${matchedEmp.name}.*\n\n` +
            `⚠️ Saturday location *must not* be the office address.\n\n` +
            `Please share your *WhatsApp Pin Location*:\n` +
            `• 📌 Tap *📎* ➔ *Location* to send GPS pin`,
        });
      }
      return;
    }

    // Typed text is strictly disabled — require actual GPS pin
    pendingSaturdayLocations.set(from, { employeeId: matchedEmp.employeeId, timestamp: Date.now() });
    await sock.sendMessage(from, {
      text:
        `⚠️ *WhatsApp Location Pin Required!* 📍\n\n` +
        `Text addresses are *not accepted* to prevent location discrepancies.\n\n` +
        `📌 *Please share your GPS Pin directly:*\n` +
        `1. Tap *📎* (or *+* on iPhone)\n` +
        `2. Tap *Location*\n` +
        `3. Tap *Send your current location* (from home)\n\n` +
        `Once received, your Saturday location will be updated automatically.`,
    });
    return;
  }

  // 8d. TOGGLE HOME LOCATION / WFH AUTO-ATTENDANCE
  if (
    cmd === 'home loc on' ||
    cmd === 'homeloc on' ||
    cmd === 'home location on' ||
    cmd === 'wfh on' ||
    cmd === 'enable home loc' ||
    cmd === 'enable wfh' ||
    cmd === 'home on'
  ) {
    const subEval = resolveSubscription(matchedEmp);
    if (!subEval.isValid) {
      await sock.sendMessage(from, {
        text: `🔴 *Subscription Expired*\n\nYour Pro attendance subscription has expired. Reply *sub* or *pay* to renew (₹99 / 1 Month or ₹149 / 3 Months) and activate WFH mode.`,
      });
      return;
    }
    if (!subEval.isPro) {
      await sock.sendMessage(from, {
        text:
          `⭐ *Pro Feature Required (₹149 / 3 Months)* 🏠\n\n` +
          `Unlimited Work-From-Home (WFH) GPS Pin mode is available exclusively on the *Pro Plan* (₹149 for 3 Months).\n\n` +
          `Your current plan: *Standard (₹99/mo)*\n\n` +
          `👉 Reply *upgrade* or *sub* to switch to Pro for ₹149 (3 Months) and unlock WFH mode!`,
      });
      return;
    }

    pendingHomeLocations.set(from, {
      employeeId: matchedEmp.employeeId,
      timestamp: Date.now(),
    });

    if (matchedEmp.homeLatitude && matchedEmp.homeLongitude) {
      const msg =
        `🏠 *Work From Home (WFH) Mode* 📍\n\n` +
        `• *Employee:* ${matchedEmp.name}\n` +
        `• *Saved Home Location:*\n_${matchedEmp.homeGeoLocation || 'Home Coordinates Saved'}_\n` +
        `• *Coordinates:* ${matchedEmp.homeLatitude}, ${matchedEmp.homeLongitude}\n\n` +
        `📍 *Share a WhatsApp Pin Location (📎)* to update your home location,\n` +
        `OR reply *ok* to activate WFH using this saved home location.\n\n` +
        `Once activated, all attendance punches will punch from home until you reply *home loc off*.`;
      await sock.sendMessage(from, { text: msg });
    } else {
      const msg =
        `🏠 *Work From Home (WFH) Mode Setup* 📍\n\n` +
        `• *Employee:* ${matchedEmp.name}\n\n` +
        `Please share your *WhatsApp Pin Location* now:\n` +
        `• 📌 Tap *📎* (or *+* on iPhone) ➔ *Location* ➔ *Send your current location* (from home)\n\n` +
        `Once pinned, all attendance punches (both scheduled auto-pilot & manual) will punch from this saved home location until you reply *home loc off*.\n\n` +
        `_(Note: Only WhatsApp GPS Pins are accepted; text addresses are disabled)_`;
      await sock.sendMessage(from, { text: msg });
    }
    return;
  }

  if (
    cmd === 'home loc off' ||
    cmd === 'homeloc off' ||
    cmd === 'home location off' ||
    cmd === 'wfh off' ||
    cmd === 'disable home loc' ||
    cmd === 'disable wfh' ||
    cmd === 'home off'
  ) {
    pendingHomeLocations.delete(from);
    const db = await getDatabase();
    await db.collection('employees').updateOne(
      { employeeId: matchedEmp.employeeId },
      {
        $set: {
          homeLocationEnabled: false,
          updatedAt: new Date().toISOString(),
        },
      }
    );
    const msg =
      `🏢 *WFH Mode Disabled — Back to Office Location!* 🟢\n\n` +
      `• *Employee:* ${matchedEmp.name}\n` +
      `• *Punch Location:* Sector 142, Noida (Default Office)\n\n` +
      `All future attendance punches will now punch from the default office location.\n\n` +
      `👉 Reply *home loc on* anytime you work from home again, or *status* to view your card.`;
    await sock.sendMessage(from, { text: msg });
    return;
  }

  // 8e. VIEW OR SET HOME LOCATION DIRECTLY
  if (
    cmd === 'home loc' ||
    cmd === 'homeloc' ||
    cmd === 'home location' ||
    cmd === 'wfh' ||
    cmd === 'wfh status' ||
    cmd.startsWith('home loc ') ||
    cmd.startsWith('homeloc ') ||
    cmd.startsWith('home location ')
  ) {
    const rawLoc = commandText.replace(/^home\s*(loc|location)?\s*/i, '').trim();
    if (!rawLoc || cmd === 'home loc' || cmd === 'homeloc' || cmd === 'home location' || cmd === 'wfh' || cmd === 'wfh status') {
      const isEnabled = matchedEmp.homeLocationEnabled;
      const statusBadge = isEnabled ? '🏠 *ACTIVE (WFH Mode)*' : '🏢 *INACTIVE (Using Office)*';

      if (matchedEmp.homeLatitude && matchedEmp.homeLongitude) {
        await sock.sendMessage(from, {
          text:
            `📍 *Home Location Status for ${matchedEmp.name}:*\n\n` +
            `• *Status:* ${statusBadge}\n` +
            `• *Address:* ${matchedEmp.homeGeoLocation || 'Home Coordinates Saved'}\n` +
            `• *Coordinates:* ${matchedEmp.homeLatitude}, ${matchedEmp.homeLongitude}\n\n` +
            `👉 Reply *${isEnabled ? 'home loc off' : 'home loc on'}* to toggle, or share a *Location Pin 📎* to update.`,
        });
      } else {
        pendingHomeLocations.set(from, { employeeId: matchedEmp.employeeId, timestamp: Date.now() });
        await sock.sendMessage(from, {
          text:
            `🏠 *No Home Location Saved Yet for ${matchedEmp.name}.*\n\n` +
            `Please share your *WhatsApp Pin Location*:\n` +
            `• 📌 Tap *📎* ➔ *Location* to send GPS pin`,
        });
      }
      return;
    }

    // Typed text is strictly disabled — require actual GPS pin
    pendingHomeLocations.set(from, { employeeId: matchedEmp.employeeId, timestamp: Date.now() });
    await sock.sendMessage(from, {
      text:
        `⚠️ *WhatsApp Location Pin Required!* 🏠\n\n` +
        `Text addresses are *not accepted* to prevent location discrepancies.\n\n` +
        `📌 *Please share your GPS Pin directly:*\n` +
        `1. Tap *📎* (or *+* on iPhone)\n` +
        `2. Tap *Location*\n` +
        `3. Tap *Send your current location* (from home)\n\n` +
        `Once received, your home location will be saved automatically.`,
    });
    return;
  }

  // 9. REFRESH LOGIN SESSION (Strictly for this sender only)
  if (cmd === 'refresh') {
    const res = await refreshHROneToken(matchedEmp);
    const replyMsg = res.success
      ? `🔄 Session extended for 7 days.\n\n👉 Reply *status* or *in* / *out* to punch`
      : `❌ Token refresh failed: ${res.error}\n\n👉 Reply *login* to re-authenticate`;
    await sock.sendMessage(from, { text: replyMsg });
    return;
  }

  // 10. LOGS (Strictly for this sender only)
  if (cmd === 'logs' || cmd === 'history') {
    const db = await getDatabase();
    const logs = await db
      .collection('punch_logs')
      .find({ employeeId: matchedEmp.employeeId })
      .sort({ executedAt: -1 })
      .limit(5)
      .toArray();

    if (logs.length === 0) {
      await sock.sendMessage(from, { text: `📜 No punch logs found for *${matchedEmp.name}*.` });
      return;
    }

    let replyMsg = `📜 *Recent Punches*\n`;
    for (const l of logs) {
      const timeStr = formatISTDateTime(l.punchTime || l.executedAt);
      const icon = l.success ? '✅' : '❌';
      const type = l.punchType === 'CHECK_IN' ? 'In' : 'Out';
      replyMsg += `• ${icon} ${type}: ${timeStr}\n`;
    }
    replyMsg += `\n👉 Reply *status* for today's card or *in* / *out* to punch`;

    await sock.sendMessage(from, { text: replyMsg });
    return;
  }

  // 11. REGULARIZE ATTENDANCE COMMAND: Query calendar & offer interactive submission
  if (
    cmd === 'regularize' ||
    cmd === 'regularise' ||
    cmd === 'ar' ||
    cmd === 'absent' ||
    cmd === 'missing punch' ||
    cmd === 'regularization'
  ) {
    const subEval = resolveSubscription(matchedEmp);
    if (!subEval.isValid) {
      await sock.sendMessage(from, {
        text: `🔴 *Subscription Expired*\n\nYour Pro attendance subscription has expired. Reply *sub* or *pay* to renew (₹99 / 1 Month or ₹149 / 3 Months) and regularize missed attendance.`,
      });
      return;
    }
    if (!subEval.isPro) {
      await sock.sendMessage(from, {
        text:
          `⭐ *Pro Feature Required (₹149 / 3 Months)* ⚡\n\n` +
          `Missed attendance auto-regularization is available exclusively on the *Pro Plan* (₹149 for 3 Months).\n\n` +
          `Your current plan: *Standard (₹99/mo)*\n\n` +
          `👉 Reply *upgrade* or *sub* to switch to Pro for ₹149 (3 Months) and unlock 1-tap regularization!`,
      });
      return;
    }

    await sock.sendMessage(from, {
      text: `⏳ Fetching attendance calendar & checking unregularized days for *${matchedEmp.name}*...`,
    });

    const now = new Date();
    const istDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
    const [currY, currM] = istDateStr.split('-').map(Number);

    const calendarRes = await fetchAttendanceCalendarDetails(matchedEmp, currY, currM);

    if (!calendarRes.success) {
      await sock.sendMessage(from, {
        text: `❌ *Failed to fetch attendance calendar:*\n\n${calendarRes.error}`,
      });
      return;
    }

    const unregDays = extractUnregularizedDays(calendarRes.data);

    if (unregDays.length === 0) {
      await sock.sendMessage(from, {
        text: `✅ No absent or missed punch days found for this month.`,
      });
      return;
    }

    const datesList = unregDays.map((d) => d.date);
    pendingRegularizations.set(from, {
      employeeId: matchedEmp.employeeId,
      dates: datesList,
      timestamp: Date.now(),
    });

    const datesStr = unregDays.map((d) => `• ${d.date} (${d.status})`).join('\n');
    await sock.sendMessage(from, {
      text: `📅 *Absent Days:*\n${datesStr}\n\nReply *yes* to regularize or *cancel*.`,
    });
    return;
  }

  // Block any attempts to access team-wide data
  if (
    cmd === 'team' ||
    cmd === 'all in' ||
    cmd === 'all out' ||
    cmd === 'all punch in' ||
    cmd === 'pause all' ||
    cmd === 'resume all'
  ) {
    await sock.sendMessage(from, {
      text: `🔒 Team-wide commands are restricted for privacy.`,
    });
    return;
  }

  // Unknown command fallback
  await sock.sendMessage(from, {
    text: `❓ Unknown command.\n\n👉 Reply *in*, *out*, *status*, or *help*`,
  });
}

async function syncAuthFromMongoDB() {
  try {
    const db = await getDatabase();
    const docs = await db.collection('whatsapp_auth_store').find({}).toArray();
    if (docs.length > 0) {
      if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
      for (const doc of docs) {
        const filePath = path.join(AUTH_DIR, String(doc._id));
        fs.writeFileSync(filePath, Buffer.from(doc.content, 'base64'));
      }
      console.log(`[WhatsApp Bot] Restored ${docs.length} auth credential files from MongoDB.`);
    }
  } catch (err) {
    console.warn('[WhatsApp Bot] Could not restore auth from MongoDB:', err);
  }
}

async function syncAuthToMongoDB() {
  try {
    if (!fs.existsSync(AUTH_DIR)) return;
    const files = fs.readdirSync(AUTH_DIR);
    const db = await getDatabase();
    for (const file of files) {
      const fullPath = path.join(AUTH_DIR, file);
      if (fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath).toString('base64');
        await db.collection('whatsapp_auth_store').updateOne(
          { _id: file as unknown as import('mongodb').ObjectId },
          { $set: { content, updatedAt: new Date() } },
          { upsert: true }
        );
      }
    }
  } catch (err) {
    console.warn('[WhatsApp Bot] Could not backup auth to MongoDB:', err);
  }
}

/**
 * Resolve the latest live WhatsApp Web version (avoiding stale Baileys defaults that cause 405 Connection Failure)
 */
async function resolveWhatsAppVersion(): Promise<[number, number, number]> {
  try {
    const waWeb = await fetchLatestWaWebVersion({});
    if (waWeb?.version && waWeb.isLatest) {
      return waWeb.version;
    }
  } catch (err) {
    console.warn('[WhatsApp Bot] fetchLatestWaWebVersion failed, falling back:', err);
  }
  const fallback = await fetchLatestBaileysVersion();
  return fallback.version;
}

/**
 * Start the WhatsApp Bot Socket
 */
export async function startWhatsAppBot() {
  if (isStartingSocket) {
    return sock;
  }
  isStartingSocket = true;

  try {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    // Only restore session from MongoDB on cold boot (or if local creds.json is missing)
    if (!hasRestoredAuthFromMongo || !fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
      await syncAuthFromMongoDB();
      hasRestoredAuthFromMongo = true;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const version = await resolveWhatsAppVersion();
    console.log(`[WhatsApp Bot] Connecting using WA Web v${version.join('.')}...`);

    const activeSock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: Browsers.macOS('Desktop'),
      syncFullHistory: false,
    });
    sock = activeSock;

    activeSock.ev.on('creds.update', async () => {
      await saveCreds();
      await syncAuthToMongoDB();
    });

    activeSock.ev.on('connection.update', async (update) => {
      // Ignore stale events from a replaced socket
      if (sock !== activeSock) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log('\n======================================================');
        console.log('📱 SCAN THIS QR CODE WITH YOUR WHATSAPP TO LINK BOT:');
        console.log('WhatsApp > Settings / Menu > Linked Devices > Link a Device');
        console.log('======================================================\n');
        qrcode.generate(qr, { small: true });
        console.log('\n======================================================\n');

        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 6 });
          const db = await getDatabase();
          await db.collection('whatsapp_session').updateOne(
            { _id: 'current_session' as unknown as import('mongodb').ObjectId },
            {
              $set: {
                status: 'PAIRING',
                qrDataUrl,
                updatedAt: new Date().toISOString(),
              },
            },
            { upsert: true }
          );
        } catch (err) {
          console.error('[WhatsApp Bot] Failed to save QR to MongoDB:', err);
        }
      }

      if (connection === 'close') {
        isSocketOpen = false;
        const boomErr = lastDisconnect?.error as Boom | undefined;
        const statusCode = boomErr?.output?.statusCode;
        const errData = boomErr?.data ? ` data=${JSON.stringify(boomErr.data)}` : '';
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.log(
          `[WhatsApp Bot] Connection closed. Reason: ${boomErr?.message || 'Unknown'} (status=${statusCode ?? 'unknown'}${errData}). Reconnecting: ${shouldReconnect}`
        );

        try {
          const db = await getDatabase();
          await db.collection('whatsapp_session').updateOne(
            { _id: 'current_session' as unknown as import('mongodb').ObjectId },
            {
              $set: {
                status: 'DISCONNECTED',
                qrDataUrl: null,
                updatedAt: new Date().toISOString(),
              },
            },
            { upsert: true }
          );
        } catch {
          // ignore
        }

        if (shouldReconnect) {
          reconnectAttempts += 1;
          const delayMs = Math.min(30000, 3000 * Math.pow(2, Math.min(reconnectAttempts - 1, 4)));
          console.log(`[WhatsApp Bot] Scheduling reconnect #${reconnectAttempts} in ${delayMs / 1000}s...`);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startWhatsAppBot().catch((err) => console.error('[WhatsApp Bot] Reconnect error:', err));
          }, delayMs);
        } else {
          console.log('[WhatsApp Bot] Logged out (401). Clearing auth store and requesting fresh QR...');
          hasRestoredAuthFromMongo = false;
          try {
            const db = await getDatabase();
            await db.collection('whatsapp_auth_store').deleteMany({});
            if (fs.existsSync(AUTH_DIR)) fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          } catch {
            // ignore
          }
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startWhatsAppBot().catch((err) => console.error('[WhatsApp Bot] Fresh QR restart error:', err));
          }, 3000);
        }
      } else if (connection === 'open') {
        isSocketOpen = true;
        reconnectAttempts = 0;
        console.log('\n✅ [WhatsApp Bot] Connected successfully to WhatsApp!');
        console.log('🤖 Send "help" to this number from any chat to interact.\n');

        try {
          const db = await getDatabase();
          const userJid = activeSock?.user?.id || '';
          const phoneNumber = userJid.split(':')[0] || userJid.split('@')[0];
          await db.collection('whatsapp_session').updateOne(
            { _id: 'current_session' as unknown as import('mongodb').ObjectId },
            {
              $set: {
                status: 'CONNECTED',
                phoneNumber: phoneNumber ? `+${phoneNumber}` : 'Connected',
                qrDataUrl: null,
                updatedAt: new Date().toISOString(),
              },
            },
            { upsert: true }
          );
        } catch (err) {
          console.error('[WhatsApp Bot] Failed to save connected state to DB:', err);
        }
      }
    });

    // Listen for incoming messages
    activeSock.ev.on('messages.upsert', async (m) => {
      if (sock !== activeSock) return;
      if (m.type !== 'notify') return;

      for (const msg of m.messages) {
        // Ignore messages sent by the bot itself
        if (msg.key.fromMe) continue;
        // Don't respond to status broadcasts
        if (msg.key.remoteJid === 'status@broadcast') continue;
        // Don't respond in group chats (attendance commands are 1-on-1 private only)
        if (msg.key.remoteJid?.endsWith('@g.us')) continue;

        const from = msg.key.remoteJid;
        if (!from) continue;

        // Extract text content or location message
        const locMsg = msg.message?.locationMessage || msg.message?.liveLocationMessage;
        let text =
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text ||
          '';

        let locationData: WhatsAppLocationData | undefined;
        if (
          locMsg &&
          typeof locMsg.degreesLatitude === 'number' &&
          typeof locMsg.degreesLongitude === 'number'
        ) {
          const regularLoc = locMsg as { name?: string | null; address?: string | null; accuracyInMeters?: number | null };
          locationData = {
            latitude: locMsg.degreesLatitude,
            longitude: locMsg.degreesLongitude,
            name: regularLoc.name || undefined,
            address: regularLoc.address || undefined,
            accuracy: regularLoc.accuracyInMeters || undefined,
          };
          if (!text) {
            text = '__LOCATION_PIN__';
          }
        }

        if (!text && !locationData) continue;

        const senderName = msg.pushName || 'User';
        try {
          await handleCommand(from, text, senderName, locationData);
        } catch (err) {
          console.error('[WhatsApp Bot] Error handling command:', err);
        }
      }
    });

    return activeSock;
  } finally {
    isStartingSocket = false;
  }
}

// Auto-run if executed directly
if (require.main === module) {
  require('dotenv').config({ path: path.resolve(process.cwd(), '.env.local') });
  startWhatsAppBot().catch((err) => console.error('[WhatsApp Bot] Fatal:', err));
}
