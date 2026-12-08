export type LatLng = [number, number]; // [lat, lng]

export type TravelMode = 'driving' | 'cycling' | 'walking';

export type MapStyle = 'dark' | 'midnight' | 'satellite';

export interface PlaceResult {
  id: string;
  name: string;
  label: string;
  lat: number;
  lng: number;
  category?: string;
  city?: string;
  country?: string;
  distanceMeters?: number;
}

export type VenueCategoryGroup =
  | 'food'
  | 'cafe'
  | 'fuel'
  | 'shop'
  | 'park'
  | 'health'
  | 'hotel'
  | 'bank'
  | 'place';

export interface OpeningHoursEvaluation {
  isOpen: boolean | null;
  statusLabel: string;
  detailLabel: string;
  raw: string;
  schedule: { day: string; hours: string }[];
}

export interface VenuePlace extends PlaceResult {
  osmType: 'node' | 'way' | 'relation';
  osmId: number;
  localName?: string;
  categoryLabel: string;
  categoryGroup: VenueCategoryGroup;
  address?: string;
  street?: string;
  housenumber?: string;
  openingHours?: OpeningHoursEvaluation;
  phone?: string;
  website?: string;
  brand?: string;
  cuisine?: string;
  wheelchair?: string;
  wifi?: string;
  outdoorSeating?: boolean;
  takeaway?: boolean;
  driveThrough?: boolean;
  delivery?: boolean;
  imageTag?: string;
  wikimediaCommons?: string;
  wikidata?: string;
  wikipedia?: string;
  photos?: string[];
  tags: Record<string, string>;
}

export interface RouteStep {
  id: string;
  instruction: string;
  distance: number; // in meters
  duration: number; // in seconds
  modifier?: string; // 'turn-left', 'turn-right', 'depart', 'arrive', etc.
  type?: string;
  location: LatLng;
  streetName?: string;
}

export interface RouteData {
  distance: number; // in meters
  duration: number; // in seconds
  geometry: LatLng[];
  steps: RouteStep[];
  startPoint: LatLng;
  endPoint: LatLng;
  destinationName: string;
}

export interface UserLocation {
  lat: number;
  lng: number;
  heading?: number | null;
  speed?: number | null;
  accuracy?: number;
}
