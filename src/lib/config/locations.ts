export interface OfficeLocation {
  geoLocation: string;
  latitude: string;
  longitude: string;
  geoAccuracy: string;
  /** Relative probability weight for randomized selection */
  weight: number;
}

/**
 * Single Source of Truth: Approved Sector 142, Noida office location variants.
 * Reference center: 28.5002451, 77.4149417 (GC28+42J, Sector 142, Noida).
 * All coordinates are verified strictly within 0m–40m of center (well under 120m
 * even after +/- 8m GPS micro-jitter) so every punch stays inside HROne's geofence.
 *
 * Weights: "Noida 142" carries 55% probability; remaining 45% is split across the other 6 variants.
 */
export const OFFICE_CENTER = {
  latitude: 28.5002451,
  longitude: 77.4149417,
  maxRadiusMeters: 120,
} as const;

export const OFFICE_LOCATIONS: OfficeLocation[] = [
  {
    // Exact Noida 142 coordinates (~25m from screenshot center) — 55% weight
    geoLocation: 'Noida 142',
    latitude: '28.5004337',
    longitude: '77.4150923',
    geoAccuracy: '11.840',
    weight: 55,
  },
  {
    // 0m from center (exact screenshot)
    geoLocation: 'GC28+42J, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5002451',
    longitude: '77.4149417',
    geoAccuracy: '11.490',
    weight: 7.5,
  },
  {
    // ~25m from center (original altF office)
    geoLocation: '210-211, altF, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5004327',
    longitude: '77.4150811',
    geoAccuracy: '12.126',
    weight: 7.5,
  },
  {
    // ~14m from center
    geoLocation: 'altF Coworking, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5003680',
    longitude: '77.4149680',
    geoAccuracy: '11.620',
    weight: 7.5,
  },
  {
    // ~18m from center
    geoLocation: 'Noida-Greater Noida Expy, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5001120',
    longitude: '77.4148350',
    geoAccuracy: '12.380',
    weight: 7.5,
  },
  {
    // ~40m from center
    geoLocation: 'Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5005120',
    longitude: '77.4152150',
    geoAccuracy: '12.150',
    weight: 7.5,
  },
  {
    // ~23m from center (exact computed Plus Code GC28+52G)
    geoLocation: 'GC28+52G, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5004180',
    longitude: '77.4150620',
    geoAccuracy: '11.750',
    weight: 7.5,
  },
];

export const DEFAULT_OFFICE_LOCATION: OfficeLocation = OFFICE_LOCATIONS[0];

/**
 * Picks a weighted randomized Sector 142 Noida office location from the approved pool
 * (~55% "Noida 142", ~45% spread across the other 6 nearby Sector 142 variants).
 */
export function getRandomOfficeLocation(): Omit<OfficeLocation, 'weight'> {
  const totalWeight = OFFICE_LOCATIONS.reduce((sum, loc) => sum + loc.weight, 0);
  let r = Math.random() * totalWeight;
  let picked = OFFICE_LOCATIONS[0];
  for (const loc of OFFICE_LOCATIONS) {
    r -= loc.weight;
    if (r <= 0) {
      picked = loc;
      break;
    }
  }
  return {
    geoLocation: picked.geoLocation,
    latitude: picked.latitude,
    longitude: picked.longitude,
    geoAccuracy: picked.geoAccuracy,
  };
}

/**
 * Checks whether an employee's base office coordinates/address belong to the
 * Noida Sector 142 office (vs. a custom remote-city office like New Delhi).
 */
export function isDefaultNoidaOffice(emp: {
  latitude?: string;
  longitude?: string;
  geoLocation?: string;
}): boolean {
  const lat = parseFloat(emp.latitude || '');
  const lng = parseFloat(emp.longitude || '');

  // If coordinates are within ~500m of Sector 142 Noida center, treat as Noida 142 office
  if (!isNaN(lat) && !isNaN(lng)) {
    const dLat = Math.abs(lat - OFFICE_CENTER.latitude);
    const dLng = Math.abs(lng - OFFICE_CENTER.longitude);
    if (dLat < 0.005 && dLng < 0.005) {
      return true;
    }
    return false;
  }

  const loc = (emp.geoLocation || '').toLowerCase();
  if (!loc) return true;
  return loc.includes('142') || loc.includes('altf') || loc.includes('gc28');
}
