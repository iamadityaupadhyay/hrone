export interface OfficeLocation {
  geoLocation: string;
  latitude: string;
  longitude: string;
  geoAccuracy: string;
}

/**
 * Single Source of Truth: Approved Sector 142, Noida office location variants.
 * All coordinates are tightly clustered (~10-25m) around 28.5002451, 77.4149417
 * so every punch stays inside HROne's approved office geofence while randomizing
 * both coordinates and address text per employee/punch.
 */
export const OFFICE_LOCATIONS: OfficeLocation[] = [
  {
    geoLocation: 'GC28+42J, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5002451',
    longitude: '77.4149417',
    geoAccuracy: '11.490',
  },
  {
    geoLocation: 'Noida 142',
    latitude: '28.5002914',
    longitude: '77.4149862',
    geoAccuracy: '11.840',
  },
  {
    geoLocation: 'Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5003382',
    longitude: '77.4150195',
    geoAccuracy: '12.150',
  },
  {
    geoLocation: '210-211, altF, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5004327',
    longitude: '77.4150811',
    geoAccuracy: '12.126',
  },
  {
    geoLocation: 'Plot No. 7, Advant Navis Business Park, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5003680',
    longitude: '77.4149680',
    geoAccuracy: '11.620',
  },
  {
    geoLocation: 'Noida-Greater Noida Expy, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5002725',
    longitude: '77.4150440',
    geoAccuracy: '12.380',
  },
  {
    geoLocation: 'GC27+4X5, Sector 142, Noida, Uttar Pradesh 201304, India',
    latitude: '28.5002190',
    longitude: '77.4149120',
    geoAccuracy: '11.750',
  },
];

export const DEFAULT_OFFICE_LOCATION: OfficeLocation = OFFICE_LOCATIONS[0];

/**
 * Picks a randomized Sector 142 Noida office location from the approved pool.
 */
export function getRandomOfficeLocation(): OfficeLocation {
  const idx = Math.floor(Math.random() * OFFICE_LOCATIONS.length);
  return OFFICE_LOCATIONS[idx];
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
    const dLat = Math.abs(lat - 28.5003);
    const dLng = Math.abs(lng - 77.415);
    if (dLat < 0.005 && dLng < 0.005) {
      return true;
    }
    return false;
  }

  const loc = (emp.geoLocation || '').toLowerCase();
  if (!loc) return true;
  return loc.includes('142') || loc.includes('altf') || loc.includes('gc28') || loc.includes('gc27') || loc.includes('advant');
}
