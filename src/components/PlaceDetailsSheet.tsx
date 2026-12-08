import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  Globe,
  MapPin,
  Navigation,
  Phone,
  X,
  Copy,
  Check,
} from 'lucide-react';
import { VenuePlace } from '../types';
import { fetchVenuePhotosFromOSM, formatDistance } from '../services/mapService';

interface Props {
  venue: VenuePlace | null;
  venues: VenuePlace[];
  onSelectVenue: (venue: VenuePlace) => void;
  onGetDirections: (venue: VenuePlace) => void;
  onClose: () => void;
  isNavigating: boolean;
}

export const PlaceDetailsSheet: React.FC<Props> = ({
  venue,
  venues,
  onSelectVenue,
  onGetDirections,
  onClose,
  isNavigating,
}) => {
  const sheetRef = useRef<HTMLDivElement>(null);
  const [photos, setPhotos] = useState<string[]>([]);
  const [failedPhotoUrls, setFailedPhotoUrls] = useState<Set<string>>(new Set());
  const [isHoursExpanded, setIsHoursExpanded] = useState(false);
  const [isCopiedCoords, setIsCopiedCoords] = useState(false);

  // Sync sheet height CSS variable so MapControls stay positioned cleanly above the sheet
  useEffect(() => {
    const el = sheetRef.current;
    if (!el || !venue || isNavigating) return;

    const syncHeight = () => {
      const rect = el.getBoundingClientRect();
      document.documentElement.style.setProperty('--route-sheet-height', `${Math.round(rect.height)}px`);
    };

    syncHeight();
    const ro = new ResizeObserver(syncHeight);
    ro.observe(el);

    return () => {
      ro.disconnect();
      document.documentElement.style.setProperty('--route-sheet-height', '0px');
    };
  }, [venue, isNavigating, isHoursExpanded, photos.length]);

  // Reset UI details & lazily fetch free OSM/Wikimedia Commons photos when active venue changes
  useEffect(() => {
    setIsHoursExpanded(false);
    setFailedPhotoUrls(new Set());
    if (!venue) {
      setPhotos([]);
      return;
    }

    const controller = new AbortController();
    fetchVenuePhotosFromOSM(venue, controller.signal)
      .then((resolved) => {
        if (!controller.signal.aborted) {
          setPhotos(resolved);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPhotos([]);
        }
      });

    return () => controller.abort();
  }, [venue?.id]);

  if (!venue || isNavigating) return null;

  const currentIndex = venues.findIndex((v) => v.id === venue.id);
  const totalCount = venues.length;
  const validPhotos = photos.filter((u) => !failedPhotoUrls.has(u));

  const handleStepVenue = (dir: -1 | 1) => {
    if (totalCount <= 1 || currentIndex === -1) return;
    const nextIdx = (currentIndex + dir + totalCount) % totalCount;
    onSelectVenue(venues[nextIdx]);
  };

  const handleCopyCoords = async () => {
    try {
      const coordText = `${venue.lat.toFixed(6)}, ${venue.lng.toFixed(6)}`;
      await navigator.clipboard?.writeText(coordText);
      setIsCopiedCoords(true);
      setTimeout(() => setIsCopiedCoords(false), 2000);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const hours = venue.openingHours;
  const amenityNotes: string[] = [];
  if (venue.cuisine) amenityNotes.push(`Cuisine: ${venue.cuisine}`);
  if (venue.takeaway) amenityNotes.push('Takeaway');
  if (venue.driveThrough) amenityNotes.push('Drive-thru');
  if (venue.delivery) amenityNotes.push('Delivery');
  if (venue.outdoorSeating) amenityNotes.push('Outdoor seating');
  if (venue.wheelchair === 'yes') amenityNotes.push('Wheelchair accessible');
  if (venue.wifi === 'wlan' || venue.wifi === 'yes' || venue.wifi === 'free') {
    amenityNotes.push('Wi-Fi available');
  }

  return (
    <div
      id="place-details-sheet"
      ref={sheetRef}
      className="fixed left-0 right-0 sm:left-6 sm:bottom-4 sm:max-w-md sm:rounded-3xl rounded-t-3xl bg-zinc-950/95 backdrop-blur-2xl border border-white/10 shadow-[0_-10px_40px_rgba(0,0,0,0.85)] z-[1200] text-white overflow-hidden pointer-events-auto select-none"
      style={{
        bottom: 0,
        paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 16px)',
      }}
    >
      {/* Top Grab Handle */}
      <div className="w-full flex flex-col items-center pt-2.5 pb-1">
        <div className="w-10 h-1 rounded-full bg-zinc-600/70" />
      </div>

      {/* Main Scrollable Content (bounded on mobile so map stays visible above) */}
      <div className="max-h-[48vh] overflow-y-auto scrollable-content px-5 pt-1 pb-2 space-y-3">
        {/* Title & Venue Pagination Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {/* Unboxed metadata line: Category · Distance */}
            <div className="flex items-center gap-1.5 text-xs text-zinc-400">
              <span className="font-medium text-sky-400">{venue.categoryLabel}</span>
              {typeof venue.distanceMeters === 'number' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{formatDistance(venue.distanceMeters)} away</span>
                </>
              )}
              {totalCount > 1 && currentIndex >= 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums text-zinc-500">
                    {currentIndex + 1} of {totalCount}
                  </span>
                </>
              )}
            </div>

            <h2 className="text-lg font-bold tracking-tight text-white leading-snug mt-0.5 truncate">
              {venue.name}
            </h2>
            {venue.localName && (
              <p className="text-xs text-zinc-400 truncate mt-0.5">{venue.localName}</p>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {totalCount > 1 && (
              <>
                <button
                  onClick={() => handleStepVenue(-1)}
                  className="min-h-[40px] min-w-[40px] rounded-full text-zinc-400 hover:text-white bg-zinc-900 border border-zinc-800 flex items-center justify-center transition active:scale-95"
                  title="Previous place"
                  aria-label="Previous place"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  onClick={() => handleStepVenue(1)}
                  className="min-h-[40px] min-w-[40px] rounded-full text-zinc-400 hover:text-white bg-zinc-900 border border-zinc-800 flex items-center justify-center transition active:scale-95"
                  title="Next place"
                  aria-label="Next place"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </>
            )}
            <button
              onClick={onClose}
              className="min-h-[40px] min-w-[40px] rounded-full text-zinc-400 hover:text-white bg-zinc-900 border border-zinc-800 flex items-center justify-center transition active:scale-95"
              title="Close venue details"
              aria-label="Close venue details"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Free Wikimedia Commons / OSM Photos Carousel (shown when images exist) */}
        {validPhotos.length > 0 && (
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
            {validPhotos.map((src, idx) => (
              <div
                key={src}
                className="relative shrink-0 w-44 h-28 rounded-2xl overflow-hidden bg-zinc-900 border border-white/10"
              >
                <img
                  src={src}
                  alt={`${venue.name} view ${idx + 1}`}
                  referrerPolicy="no-referrer"
                  loading="lazy"
                  onError={() =>
                    setFailedPhotoUrls((prev) => {
                      const next = new Set(prev);
                      next.add(src);
                      return next;
                    })
                  }
                  className="w-full h-full object-cover"
                />
              </div>
            ))}
          </div>
        )}

        {/* Structured Details Rows (Hairline Dividers) */}
        <div className="divide-y divide-zinc-900 border-t border-zinc-900 text-xs">
          {/* Open / Close Hours */}
          <div className="py-2.5">
            {hours ? (
              <div>
                <button
                  type="button"
                  onClick={() => hours.schedule.length > 0 && setIsHoursExpanded(!isHoursExpanded)}
                  className="w-full flex items-center justify-between gap-2 text-left min-h-[28px]"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Clock className="w-4 h-4 text-zinc-400 shrink-0" />
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`font-semibold ${
                          hours.isOpen === true
                            ? 'text-emerald-400'
                            : hours.isOpen === false
                            ? 'text-rose-400'
                            : 'text-zinc-200'
                        }`}
                      >
                        {hours.statusLabel}
                      </span>
                      {hours.detailLabel && hours.detailLabel !== hours.statusLabel && (
                        <>
                          <span className="text-zinc-600" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-zinc-300 tabular-nums">{hours.detailLabel}</span>
                        </>
                      )}
                    </div>
                  </div>
                  {hours.schedule.length > 0 &&
                    (isHoursExpanded ? (
                      <ChevronUp className="w-4 h-4 text-zinc-500 shrink-0" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-zinc-500 shrink-0" />
                    ))}
                </button>

                {isHoursExpanded && hours.schedule.length > 0 && (
                  <div className="mt-2 pl-6 space-y-1 text-[11px] text-zinc-400">
                    {hours.schedule.map((row) => (
                      <div key={row.day} className="flex items-center justify-between gap-4">
                        <span className="text-zinc-500 font-medium w-9">{row.day}</span>
                        <span className="text-zinc-300 tabular-nums">{row.hours}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-2.5 text-zinc-500">
                <Clock className="w-4 h-4 text-zinc-500 shrink-0" />
                <span>Opening hours not mapped in OpenStreetMap</span>
              </div>
            )}
          </div>

          {/* Exact Location Address & Coordinates */}
          <div className="py-2.5 flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <MapPin className="w-4 h-4 text-zinc-400 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-zinc-200 leading-snug">
                  {venue.address || `${venue.lat.toFixed(5)}, ${venue.lng.toFixed(5)}`}
                </p>
                {venue.address && (
                  <p className="text-[11px] text-zinc-500 tabular-nums mt-0.5">
                    {venue.lat.toFixed(5)}, {venue.lng.toFixed(5)}
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={handleCopyCoords}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-900 transition shrink-0"
              title="Copy coordinates"
              aria-label="Copy coordinates"
            >
              {isCopiedCoords ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          {/* Phone */}
          {venue.phone && (
            <div className="py-2.5">
              <a
                href={`tel:${venue.phone.replace(/[^\d+]/g, '')}`}
                className="flex items-center gap-2.5 text-sky-400 hover:text-sky-300 transition"
              >
                <Phone className="w-4 h-4 shrink-0" />
                <span className="tabular-nums font-medium">{venue.phone}</span>
              </a>
            </div>
          )}

          {/* Website */}
          {venue.website && (
            <div className="py-2.5">
              <a
                href={venue.website}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-between gap-2 text-sky-400 hover:text-sky-300 transition"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Globe className="w-4 h-4 shrink-0" />
                  <span className="truncate font-medium">
                    {venue.website.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '')}
                  </span>
                </div>
                <ExternalLink className="w-3.5 h-3.5 shrink-0 text-zinc-500" />
              </a>
            </div>
          )}

          {/* OSM Tags / Services (Clean unboxed inline metadata) */}
          {amenityNotes.length > 0 && (
            <div className="py-2.5 text-zinc-400 leading-relaxed">
              {amenityNotes.join(' · ')}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Sticky Action CTA */}
      <div className="px-5 pt-2">
        <button
          onClick={() => onGetDirections(venue)}
          id="place-directions-btn"
          className="w-full min-h-[46px] flex items-center justify-center gap-2 py-3 px-4 rounded-2xl bg-sky-500 hover:bg-sky-400 text-black font-bold text-sm tracking-wide shadow-[0_0_24px_rgba(56,189,248,0.4)] active:scale-[0.98] transition"
        >
          <Navigation className="w-4 h-4 fill-current" />
          <span>Directions</span>
        </button>
      </div>
    </div>
  );
};
