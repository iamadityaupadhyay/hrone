import { updateEmployeePunchState } from '@/lib/db/employees';
import { addPunchLog } from '@/lib/db/logs';
import { DEFAULT_OFFICE_LOCATION, getRandomOfficeLocation, isDefaultNoidaOffice } from '@/lib/config/locations';
import { EmployeeProfile, PunchLog } from '@/lib/types/employee';
import { refreshHROneToken } from './token';

export interface PunchExecutionResult {
  success: boolean;
  httpStatus?: number;
  punchTime: string;
  responsePayload?: unknown;
  error?: string;
  logId?: string;
  location?: string;
  isHomeLocation?: boolean;
}

/**
 * Returns formatted date-time string in Asia/Kolkata (IST): "YYYY-MM-DDTHH:mm"
 */
export function getISTPunchTime(date: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });


  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  let hourStr = get('hour');
  if (hourStr === '24') hourStr = '00';

  return `${get('year')}-${get('month')}-${get('day')}T${hourStr}:${get('minute')}`;
}

/**
 * Add realistic GPS micro-jitter (+/- ~8 meters) so every punch coordinate varies slightly
 * while staying strictly inside the approved office geofence.
 */
function getJitteredLocation(latStr?: string, lngStr?: string, accStr?: string) {
  const baseLat = parseFloat(latStr || DEFAULT_OFFICE_LOCATION.latitude);
  const baseLng = parseFloat(lngStr || DEFAULT_OFFICE_LOCATION.longitude);
  const baseAcc = parseFloat(accStr || DEFAULT_OFFICE_LOCATION.geoAccuracy);

  // Random offset up/down by +/- 0.00008 degrees (~8 meters)
  const latJitter = (Math.random() - 0.5) * 0.00016;
  const lngJitter = (Math.random() - 0.5) * 0.00016;
  const accJitter = (Math.random() - 0.5) * 2.4; // +/- 1.2m accuracy variation

  return {
    latitude: (baseLat + latJitter).toFixed(7),
    longitude: (baseLng + lngJitter).toFixed(7),
    geoAccuracy: Math.max(5.0, baseAcc + accJitter).toFixed(3),
  };
}

export function getRandomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Generate humanized planned punch time (HH:mm) within min/max bounds with slight buffer
 */
export function generateRandomPunchTime(minTimeStr: string, maxTimeStr: string): string {
  const [minH, minM] = minTimeStr.split(':').map(Number);
  const [maxH, maxM] = maxTimeStr.split(':').map(Number);

  const minTotalMinutes = minH * 60 + minM;
  const maxTotalMinutes = maxH * 60 + maxM;

  const windowMinutes = Math.max(0, maxTotalMinutes - minTotalMinutes);
  const buffer = windowMinutes >= 60 ? 5 : (windowMinutes >= 20 ? 1 : 0);

  const bufferedMin = Math.min(minTotalMinutes + buffer, maxTotalMinutes - buffer);
  const bufferedMax = Math.max(minTotalMinutes + buffer, maxTotalMinutes - buffer);

  const randomMinutes = getRandomInt(bufferedMin, bufferedMax);
  const h = Math.floor(randomMinutes / 60);
  const m = randomMinutes % 60;

  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Check if current time (HH:mm) matches or has passed planned time (within window)
 */
export function isTimeTriggerMatch(currentTimeStr: string, plannedTimeStr: string, maxWindowHours = 4): boolean {
  const [currH, currM] = currentTimeStr.split(':').map(Number);
  const [planH, planM] = plannedTimeStr.split(':').map(Number);

  const currTotal = currH * 60 + currM;
  const planTotal = planH * 60 + planM;

  return currTotal >= planTotal && currTotal <= planTotal + (maxWindowHours * 60);
}

/**
 * Determines the effective punch location considering:
 * 1. Home Location (WFH mode) if enabled and coordinates exist
 * 2. Saturday Remote Location if punch is on Saturday and configured
 * 3. Default office location
 */
export function getEffectivePunchLocation(
  employee: EmployeeProfile,
  isSaturday: boolean = false
): {
  latitude: string;
  longitude: string;
  geoAccuracy: string;
  geoLocation: string;
  isHomeLocation: boolean;
  isSaturdayLocation: boolean;
} {
  const isHomeLoc = Boolean(employee.homeLocationEnabled && employee.homeLatitude && employee.homeLongitude);
  const isSatRemote = !isHomeLoc && isSaturday && Boolean(employee.saturdayLatitude && employee.saturdayLongitude);

  // For standard Sector 142 Noida office punches, randomize across our approved nearby locations pool
  const officeLoc =
    !isHomeLoc && !isSatRemote && isDefaultNoidaOffice(employee)
      ? getRandomOfficeLocation()
      : null;

  const latitude = isHomeLoc
    ? employee.homeLatitude!
    : isSatRemote
    ? employee.saturdayLatitude!
    : officeLoc
    ? officeLoc.latitude
    : (employee.latitude || DEFAULT_OFFICE_LOCATION.latitude);

  const longitude = isHomeLoc
    ? employee.homeLongitude!
    : isSatRemote
    ? employee.saturdayLongitude!
    : officeLoc
    ? officeLoc.longitude
    : (employee.longitude || DEFAULT_OFFICE_LOCATION.longitude);

  const geoAccuracy = isHomeLoc
    ? employee.homeGeoAccuracy || '12.000'
    : isSatRemote
    ? employee.saturdayGeoAccuracy || '12.000'
    : officeLoc
    ? officeLoc.geoAccuracy
    : (employee.geoAccuracy || DEFAULT_OFFICE_LOCATION.geoAccuracy);

  const geoLocation = isHomeLoc
    ? employee.homeGeoLocation || 'Home / Remote Location'
    : isSatRemote
    ? employee.saturdayGeoLocation || 'Saturday Remote Location'
    : officeLoc
    ? officeLoc.geoLocation
    : (employee.geoLocation || DEFAULT_OFFICE_LOCATION.geoLocation);

  return {
    latitude,
    longitude,
    geoAccuracy,
    geoLocation,
    isHomeLocation: isHomeLoc,
    isSaturdayLocation: isSatRemote,
  };
}

export async function executePunch(
  employee: EmployeeProfile,
  punchType: 'CHECK_IN' | 'CHECK_OUT',
  triggerType: 'AUTOMATED' | 'MANUAL' = 'MANUAL',
  customPunchTime?: string
): Promise<PunchExecutionResult> {
  let activeJwt = employee.jwtToken;
  let activeRefresh = employee.refreshToken;

  // 1. Check if token is expired or close to expiration (within 2 hours)
  const isTokenExpiring =
    !employee.tokenExpiry ||
    new Date(employee.tokenExpiry).getTime() - Date.now() < 2 * 60 * 60 * 1000;

  if (isTokenExpiring && employee.refreshToken) {
    console.log(`[Punch] Refreshing token for employee ${employee.name} (${employee.employeeId})`);
    const refreshRes = await refreshHROneToken(employee);
    if (refreshRes.success && refreshRes.accessToken && refreshRes.refreshToken) {
      activeJwt = refreshRes.accessToken;
      activeRefresh = refreshRes.refreshToken;
    }
  }

  const endpoint = 'https://app.hrone.cloud/api/timeoffice/mobile/checkin/Attendance/Request';
  const punchTime = customPunchTime || getISTPunchTime();
  const domain = employee.companyDomainCode || 'uharvest';

  // Check if punch is happening on a Saturday (Day 6 in IST)
  const punchDateStr = punchTime.split('T')[0];
  const dayOfWeek = new Date(`${punchDateStr}T12:00:00+05:30`).getDay();
  const isSaturday = dayOfWeek === 6;

  // Resolve effective location (Home WFH > Saturday Remote > Office)
  const effectiveLoc = getEffectivePunchLocation(employee, isSaturday);
  const jitteredGeo = getJitteredLocation(effectiveLoc.latitude, effectiveLoc.longitude, effectiveLoc.geoAccuracy);

  const payload = {
    requestType: 'A',
    applyRequestSource: 10,
    employeeId: employee.employeeId,
    latitude: jitteredGeo.latitude,
    longitude: jitteredGeo.longitude,
    geoAccuracy: jitteredGeo.geoAccuracy,
    geoLocation: effectiveLoc.geoLocation,
    punchTime,
    remarks: '',
    uploadedPhotoOneName: '',
    uploadedPhotoOnePath: '',
    uploadedPhotoTwoName: '',
    uploadedPhotoTwoPath: '',
    attendanceSource: 'M',
    attendanceType: 'Online',
  };

  const makeRequest = async (jwt: string, refresh: string) => {
    return await fetch(endpoint, {
      method: 'POST',
      headers: {
        'accept': 'application/json, text/plain, */*',
        'accept-language': 'en-US,en;q=0.8',
        'accessmode': 'W',
        'content-type': 'application/json',
        'domaincode': domain,
        'origin': 'https://app.hrone.cloud',
        'referer': 'https://app.hrone.cloud/app',
        'cookie': `JwtTokenCookie=${jwt}; RefreshTokenCookie=${refresh}`,
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
        'x-requested-with': 'https://app.hrone.cloud',
      },
      body: JSON.stringify(payload),
    });
  };

  let response: Response;
  let responsePayload: unknown;
  let success = false;
  let httpStatus: number | undefined;
  let errorMessage: string | undefined;

  try {
    response = await makeRequest(activeJwt, activeRefresh);
    httpStatus = response.status;

    // If 401 Unauthorized, attempt immediate token refresh and retry once
    if (httpStatus === 401 && employee.refreshToken) {
      console.log(`[Punch] Got 401. Retrying after token refresh...`);
      const refreshRes = await refreshHROneToken(employee);
      if (refreshRes.success && refreshRes.accessToken && refreshRes.refreshToken) {
        activeJwt = refreshRes.accessToken;
        activeRefresh = refreshRes.refreshToken;
        response = await makeRequest(activeJwt, activeRefresh);
        httpStatus = response.status;
      }
    }

    const text = await response.text();
    try {
      responsePayload = JSON.parse(text);
    } catch {
      responsePayload = text;
    }

    if (response.ok) {
      const payloadObj =
        typeof responsePayload === 'object' && responsePayload !== null
          ? (responsePayload as Record<string, unknown>)
          : null;

      if (payloadObj && 'validationType' in payloadObj) {
        if (String(payloadObj.validationType) === '0') {
          success = true;
        } else {
          success = false;
          errorMessage = payloadObj.message
            ? String(payloadObj.message)
            : `HROne rejected punch (validationType: ${String(payloadObj.validationType)})`;
        }
      } else {
        success = false;
        errorMessage =
          payloadObj && 'message' in payloadObj
            ? String(payloadObj.message)
            : 'Unexpected HROne response: missing validationType';
      }
    } else {
      errorMessage =
        typeof responsePayload === 'object' && responsePayload !== null && 'message' in responsePayload
          ? String((responsePayload as Record<string, unknown>).message)
          : `HTTP ${httpStatus} failed`;
    }
  } catch (err: unknown) {
    errorMessage = err instanceof Error ? err.message : 'Network error during punch request';
  }

  // Update DB state
  await updateEmployeePunchState(employee.employeeId, punchType, success, punchTime);

  // Log in punch audit collection
  const logData: Omit<PunchLog, '_id'> = {
    employeeId: employee.employeeId,
    employeeName: employee.name,
    punchType,
    punchTime,
    executedAt: new Date().toISOString(),
    success,
    httpStatus,
    responsePayload,
    error: errorMessage,
    triggerType,
  };

  const logId = await addPunchLog(logData);

  return {
    success,
    httpStatus,
    punchTime,
    responsePayload,
    error: errorMessage,
    logId,
    location: effectiveLoc.geoLocation,
    isHomeLocation: effectiveLoc.isHomeLocation,
  };
}
