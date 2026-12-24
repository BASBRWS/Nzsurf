/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo, useRef, lazy, Suspense } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { UserProfile, SurfSpot, ForecastData, SurfAdvice, SharedSpot } from './types';
import { INITIAL_USER, DEFAULT_SPOTS } from './constants';
import { getSurfAdvice } from './services/geminiService';
import { TacticalDashboard } from './components/TacticalDashboard';
import { TacticalBottomNav, TacticalTab } from './components/TacticalBottomNav';
import { WeekView } from './components/WeekView';
import { fetchSpotForecastWithAlgo } from './services/liveV2';
import { CoastView } from './components/tide/CoastView';
import { BrandMark, BrandWordmark } from './components/tide/Brand';
import { LocationPermissionModal } from './components/LocationPermissionModal';
import { BetaNoticeModal } from './components/BetaNoticeModal';
import { RegionalSeoGuide } from './components/RegionalSeoGuide';
import { 
  Waves, 
  Wind, 
  MapPin, 
  User as UserIcon, 
  Settings, 
  LogOut, 
  Navigation, 
  Share2, 
  ChevronDown, 
  Sparkles,
  Compass,
  Clock,
  MessageSquare,
  Users,
  Maximize2,
  Plus
} from 'lucide-react';
import { cn } from './lib/utils';
import { withAreaDefaults } from './utils/spotKnowledge';
import { CATALOG_BY_ID, toSurfSpot } from './data/spotCatalog';
import { pickNow } from './utils/surfMoments';
import { Capacitor } from '@capacitor/core';
import { 
  auth, 
  db, 
  googleProvider,
  signInWithPopup,
  signInWithGoogleSmart,
  signOut,
  onAuthStateChanged, 
  doc, 
  getDoc,
  onSnapshot, 
  setDoc, 
  updateDoc, 
  deleteDoc,
  collection, 
  addDoc, 
  query, 
  where,
  handleFirestoreError, 
  OperationType, 
  User 
} from './lib/firebase';
import { isOwnerEmail } from './lib/admin';

// Zware schermen/modals pas laden als ze nodig zijn (kleinere eerste download).
const SpotMap = lazy(() => import('./components/SpotMap').then(m => ({ default: m.SpotMap })));
const TacticalSessionWindow = lazy(() => import('./components/TacticalSessionWindow').then(m => ({ default: m.TacticalSessionWindow })));
const TacticalAICoach = lazy(() => import('./components/TacticalAICoach').then(m => ({ default: m.TacticalAICoach })));
const ProfileSettings = lazy(() => import('./components/ProfileSettings').then(m => ({ default: m.ProfileSettings })));
const WeatherPanel = lazy(() => import('./components/WeatherPanel').then(m => ({ default: m.WeatherPanel })));
const SpotReportComponent = lazy(() => import('./components/SpotReport').then(m => ({ default: m.SpotReport })));
const CommunitySection = lazy(() => import('./components/CommunitySection').then(m => ({ default: m.CommunitySection })));
const FeedbackModal = lazy(() => import('./components/FeedbackModal').then(m => ({ default: m.FeedbackModal })));
const AdviceModal = lazy(() => import('./components/AdviceModal').then(m => ({ default: m.AdviceModal })));
const AddSpotModal = lazy(() => import('./components/AddSpotModal').then(m => ({ default: m.AddSpotModal })));
const KnownSpots = lazy(() => import('./components/KnownSpots').then(m => ({ default: m.KnownSpots })));

// true zodra een modal één keer open is geweest: pas dan laden we de (lazy) code,
// en daarna blijft hij gemount zodat sluit-animaties gewoon werken.
function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  useEffect(() => { if (open) setOpened(true); }, [open]);
  return opened || open;
}

export default function App() {
  const [user, setUser] = useState<UserProfile>(INITIAL_USER);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [sharedSpots, setSharedSpots] = useState<SurfSpot[]>([]);
  // Bekende spot die via een link (?spot=...) bekeken wordt maar nog niet in het profiel staat.
  const [previewSpotId, setPreviewSpotId] = useState<string | null>(() => {
    try {
      const id = new URLSearchParams(window.location.search).get('spot');
      return id && CATALOG_BY_ID.has(id) ? id : null;
    } catch { return null; }
  });
  const [selectedSpotId, setSelectedSpotId] = useState<string>(DEFAULT_SPOTS[0].id);
  const [forecast, setForecast] = useState<ForecastData[]>([]);
  const [isForecastLoading, setIsForecastLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<TacticalTab | 'community' | 'report'>('forecast');
  const [advice, setAdvice] = useState<SurfAdvice | null>(null);
  const [selectedForecastHour, setSelectedForecastHour] = useState<ForecastData | null>(null);
  const [isAdviceLoading, setIsAdviceLoading] = useState(false);
  const [isAdviceModalOpen, setIsAdviceModalOpen] = useState(false);
  const [isAddSpotModalOpen, setIsAddSpotModalOpen] = useState(false);
  const [newSpotInitialCoords, setNewSpotInitialCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [userCoords, setUserCoords] = useState<{ lat: number, lng: number } | null>(null);
  const [isPermissionModalOpen, setIsPermissionModalOpen] = useState(false);
  const [permissionReason, setPermissionReason] = useState('');
  const [isFeedbackOpen, setIsFeedbackOpen] = useState(false);
  const [isBetaNoticeOpen, setIsBetaNoticeOpen] = useState(false);
  const mountAdviceModal = useOpenedOnce(isAdviceModalOpen);
  const mountAddSpotModal = useOpenedOnce(isAddSpotModalOpen);
  const mountFeedbackModal = useOpenedOnce(isFeedbackOpen);

  // Combine default system spots, user's saved/custom spots, and public shared spots
  const allSpots = useMemo<SurfSpot[]>(() => {
    const spotMap = new Map<string, SurfSpot>();
    // 1. Default system spots
    DEFAULT_SPOTS.forEach(s => spotMap.set(s.id, s));
    // 2. User's saved / custom spots from profile or localStorage
    (user.savedSpots || []).forEach(s => spotMap.set(s.id, s));
    // 3. Shared community spots from Firestore
    sharedSpots.forEach(s => spotMap.set(s.id, s));
    // 4. Bekende spot die via een link bekeken wordt (nog niet toegevoegd)
    const preview = previewSpotId ? CATALOG_BY_ID.get(previewSpotId) : undefined;
    if (preview && !spotMap.has(preview.id)) spotMap.set(preview.id, toSurfSpot(preview));
    // Zelf aangemaakte spots erven gebiedskennis (o.a. Atlantisch o.b.v. coördinaten).
    return Array.from(spotMap.values()).map(withAreaDefaults);
  }, [user.savedSpots, sharedSpots, previewSpotId]);

  // Spots die de gebruiker zelf in zijn lijst heeft (standaard + opgeslagen).
  const savedSpotIds = useMemo(
    () => new Set<string>([...DEFAULT_SPOTS.map(s => s.id), ...(user.savedSpots || []).map(s => s.id)]),
    [user.savedSpots]
  );

  // Selected Surf Spot
  const selectedSpot = useMemo(() => 
    allSpots.find(s => s.id === selectedSpotId) || allSpots[0]
  , [selectedSpotId, allSpots]);

  // Listen to community shared spots in Firestore
  useEffect(() => {
    try {
      const qShared = query(collection(db, 'sharedSpots'));
      const unsubscribe = onSnapshot(qShared, (snapshot) => {
        const spotsFromDb: SurfSpot[] = snapshot.docs.map(docSnap => {
          const d = docSnap.data();
          return {
            id: `shared-${docSnap.id}`,
            name: d.name,
            lat: d.lat,
            lng: d.lng,
            type: d.type || 'beachbreak',
            bestWind: d.bestWind || ['O', 'ZO'],
            bestSwell: d.bestSwell || ['NW', 'WNW'],
            coastlineAngle: d.coastlineAngle || 300,
            tideStation: d.tideStation
          };
        });
        setSharedSpots(spotsFromDb);
      }, (err) => {
        console.warn('Could not listen to sharedSpots:', err);
      });
      return () => unsubscribe();
    } catch (e) {
      console.warn('Error setting up sharedSpots listener:', e);
    }
  }, []);

  // Handle URL query parameter (?spot=...) for SEO and direct links
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const urlSpot = params.get('spot');
      if (urlSpot) {
        const found = allSpots.find(s => s.id === urlSpot);
        if (found) {
          setSelectedSpotId(found.id);
        }
      }
    } catch (e) {
      // Ignore URL parsing errors
    }
  }, [allSpots]);

  // Voorspellingsaudit: Surfline en surfnerd weren servers; de admin-app haalt ze op
  // via een browservenster. Omdat er een venster opent, vragen we het 1x per dag.
  // Webcam Maasvlakte: ook een zichtbaar venster (YouTube), dus ook bij openen vragen,
  // als het licht is en de laatste meting een paar uur oud is.
  const [auditPrompt, setAuditPrompt] = useState<'hidden' | 'ask' | 'busy' | string>('hidden');
  const [auditDue, setAuditDue] = useState<{ collect: boolean; webcam: boolean }>({ collect: false, webcam: false });
  const [auditBusy, setAuditBusy] = useState('');
  const auditPromptRef = useRef(auditPrompt);
  auditPromptRef.current = auditPrompt;
  useEffect(() => {
    const email = authUser?.email?.toLowerCase();
    if (!isOwnerEmail(email)) return;
    if (!Capacitor.isNativePlatform()) return;
    const check = () => {
      if (auditPromptRef.current !== 'hidden' || document.visibilityState !== 'visible') return;
      Promise.all([import('./services/auditCollector'), import('./services/webcamMeasure')])
        .then(([a, w]) => {
          const due = { collect: a.appCollectDueToday(), webcam: w.webcamDueNow() };
          if (due.collect || due.webcam) { setAuditDue(due); setAuditPrompt('ask'); }
        })
        .catch(() => {});
    };
    check();
    // Ook bij terugkeren naar de app (die blijft vaak uren open op de achtergrond).
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, [authUser]);
  const runAuditCollect = async () => {
    setAuditPrompt('busy');
    const out: string[] = [];
    if (auditDue.collect) {
      setAuditBusy('Surfline ophalen… Tik een Cloudflare-vinkje aan als dat verschijnt.');
      try {
        const m = await import('./services/auditCollector');
        const r = await m.runAppAuditCollect();
        if (r) out.push(...r);
      } catch (e: any) {
        out.push(`Ophalen mislukt: ${e?.message || e}`);
      }
    }
    if (auditDue.webcam) {
      setAuditBusy('Webcam Maasvlakte: 60 s meten… Tik zo nodig op "Alles accepteren" of ▶.');
      try {
        const w = await import('./services/webcamMeasure');
        const m = await w.runWebcamMeasurement(allSpots, st => setAuditBusy(`Webcam: ${st}`));
        out.push(m.result.framesUsable
          ? `webcam: ${m.result.waveFaceM ?? '?'} m (${m.result.heightClass ?? '?'}), ${m.result.framesUsable}/${m.frames} beelden bruikbaar`
          : `webcam: opgeslagen, maar de branding was op geen beeld te zien`);
      } catch (e: any) {
        (await import('./services/webcamMeasure')).markWebcamHandled();
        out.push(`webcam mislukt: ${e?.message || e}`);
      }
    }
    setAuditPrompt(out.length ? out.join(' · ') : 'hidden');
  };
  const skipAuditCollect = async () => {
    setAuditPrompt('hidden');
    if (auditDue.collect) (await import('./services/auditCollector')).markAppCollectHandled();
    if (auditDue.webcam) (await import('./services/webcamMeasure')).markWebcamHandled();
  };

  // Auth Listener
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      setAuthUser(firebaseUser);
      setIsAuthLoading(false);
    });
    return () => unsubscribe();
  }, []);

  // Sync user profile from Firestore or local storage
  useEffect(() => {
    if (!authUser) {
      const localUserStr = localStorage.getItem('nzs_tactical_user');
      if (localUserStr) {
        try {
          setUser(JSON.parse(localUserStr));
        } catch (e) {
          setUser(INITIAL_USER);
        }
      }
      return;
    }

    const userDocRef = doc(db, 'users', authUser.uid);
    const unsubscribe = onSnapshot(userDocRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data() as UserProfile;
        setUser({
          ...data,
          uid: authUser.uid,
          email: data.email || authUser.email || undefined,
          displayName: data.displayName || authUser.displayName || undefined
        });

        // "Laatst actief" bijwerken (max. 1x per uur, scheelt schrijfacties).
        // Was bij de redesign weggevallen, waardoor het adminoverzicht bleef hangen.
        const now = new Date();
        const lastActive = data.lastActiveAt ? new Date(data.lastActiveAt) : null;
        if (!lastActive || now.getTime() - lastActive.getTime() > 3600000) {
          updateDoc(userDocRef, {
            lastActiveAt: now.toISOString(),
            lastPlatform: Capacitor.getPlatform() // 'web' of 'android'
          }).catch(console.error);
        }
      } else {
        const newUser: UserProfile = { 
          ...INITIAL_USER, 
          uid: authUser.uid,
          email: authUser.email || '',
          displayName: authUser.displayName || 'Selmeen_205s',
          savedSpots: [...DEFAULT_SPOTS],
          createdAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
          lastPlatform: Capacitor.getPlatform()
        };
        setDoc(userDocRef, newUser).catch(console.error);
      }
    });

    return () => unsubscribe();
  }, [authUser]);

  // Fetch live surf forecast data for selected spot.
  // Mislukt het ophalen, dan valt de app terug op de laatste goede verwachting
  // (max. 24 uur oud) en toont hij een melding met "Opnieuw proberen".
  const [forecastError, setForecastError] = useState<string | null>(null);
  const [forecastStaleAt, setForecastStaleAt] = useState<string | null>(null);
  const [forecastReload, setForecastReload] = useState(0);
  const [forecastAlgo, setForecastAlgo] = useState<string>('');
  useEffect(() => {
    let cancelled = false;
    const cacheKey = selectedSpot ? `nzs_forecast_cache_${selectedSpot.id}` : '';
    const loadForecast = async () => {
      if (!selectedSpot) return;
      setIsForecastLoading(true);
      setForecastError(null);
      try {
        // NzSurf v2 (live): v1 + gekalibreerde modellen; valt zelf terug op v1.
        const { data, note } = await fetchSpotForecastWithAlgo(selectedSpot);
        if (cancelled) return;
        setForecast(data);
        setForecastAlgo(note);
        setForecastStaleAt(null);
        try { localStorage.setItem(cacheKey, JSON.stringify({ at: new Date().toISOString(), data })); } catch { /* opslag vol of niet beschikbaar */ }
      } catch (error) {
        console.error('Failed to load forecast:', error);
        if (cancelled) return;
        let cached: { at: string; data: ForecastData[] } | null = null;
        try { cached = JSON.parse(localStorage.getItem(cacheKey) || 'null'); } catch { cached = null; }
        if (cached?.data?.length && Date.now() - Date.parse(cached.at) < 24 * 3600e3) {
          setForecast(cached.data);
          setForecastStaleAt(cached.at);
        } else {
          setForecast([]);
          setForecastStaleAt(null);
        }
        setForecastError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!cancelled) setIsForecastLoading(false);
      }
    };
    loadForecast();
    return () => { cancelled = true; };
  }, [selectedSpot, forecastReload]);

  const handleUpdateProfile = async (updatedUser: UserProfile) => {
    setUser(updatedUser);
    if (authUser) {
      try {
        // De rol wordt alleen door de eigenaar gezet; altijd de huidige rol meesturen,
        // anders weigeren de Firestore-regels het opslaan van het profiel.
        const { role: _role, ...rest } = updatedUser;
        await setDoc(doc(db, 'users', authUser.uid), user.role ? { ...rest, role: user.role } : rest);
      } catch (err) {
        console.error("Error updating user:", err);
      }
    } else {
      localStorage.setItem('nzs_tactical_user', JSON.stringify(updatedUser));
    }
  };

  const handleAddSpot = async (spotData: {
    name: string;
    lat: number;
    lng: number;
    type: 'beachbreak' | 'pointbreak' | 'reefbreak';
    bestWind: string[];
    bestSwell: string[];
    coastlineAngle: number;
    isPublic: boolean;
  }) => {
    const newId = `custom-${Date.now()}`;
    const newSpot: SurfSpot = {
      id: newId,
      name: spotData.name.trim(),
      lat: spotData.lat,
      lng: spotData.lng,
      type: spotData.type,
      bestWind: spotData.bestWind && spotData.bestWind.length > 0 ? spotData.bestWind : ['O', 'ZO', 'NO'],
      bestSwell: spotData.bestSwell && spotData.bestSwell.length > 0 ? spotData.bestSwell : ['NW', 'WNW', 'W'],
      coastlineAngle: spotData.coastlineAngle || 300,
      bathymetryProfile: 'sandbanks'
    };

    // Save into user profile's savedSpots
    const existingSaved = user.savedSpots || [];
    const updatedSaved = [...existingSaved.filter(s => s.id !== newId), newSpot];
    const updatedUser = { 
      ...user, 
      savedSpots: updatedSaved,
      favoriteSpotId: user.favoriteSpotId || newId
    };
    await handleUpdateProfile(updatedUser);

    // If marked public and user is authenticated, also share to sharedSpots in Firestore
    if (spotData.isPublic && authUser) {
      try {
        await addDoc(collection(db, 'sharedSpots'), {
          creatorId: authUser.uid,
          creatorName: authUser.displayName || 'Surfer',
          name: newSpot.name,
          lat: newSpot.lat,
          lng: newSpot.lng,
          type: newSpot.type,
          bestWind: newSpot.bestWind,
          bestSwell: newSpot.bestSwell,
          coastlineAngle: newSpot.coastlineAngle,
          createdAt: new Date().toISOString()
        });
      } catch (err) {
        console.error("Fout bij opslaan van gedeelde spot in Firestore:", err);
      }
    }

    // Automatically select the newly created spot
    setSelectedSpotId(newId);
    setIsAddSpotModalOpen(false);
    setNewSpotInitialCoords(null);
  };

  // Bekende spot overnemen in het eigen profiel (niet standaard aan).
  const handleAdoptSpot = async (spotId: string) => {
    const known = CATALOG_BY_ID.get(spotId);
    if (!known) return;
    if (!savedSpotIds.has(spotId)) {
      const existingSaved = user.savedSpots || [];
      await handleUpdateProfile({ ...user, savedSpots: [...existingSaved, toSurfSpot(known)] });
    }
    setSelectedSpotId(spotId);
  };

  const handleDeleteSpot = async (spotId: string) => {
    // Prevent deletion of default core North Sea spots
    if (DEFAULT_SPOTS.some(s => s.id === spotId)) {
      alert("Standaard Noordzee spots kunnen niet worden verwijderd.");
      return;
    }

    // Remove from user saved spots
    const existingSaved = user.savedSpots || [];
    const updatedSaved = existingSaved.filter(s => s.id !== spotId);
    await handleUpdateProfile({ ...user, savedSpots: updatedSaved });

    // If it's a shared spot from Firestore, delete document if creator or admin
    if (spotId.startsWith('shared-')) {
      const rawDbId = spotId.replace('shared-', '');
      try {
        await deleteDoc(doc(db, 'sharedSpots', rawDbId));
      } catch (err) {
        console.error("Fout bij verwijderen van gedeelde spot:", err);
      }
    }

    // If currently selected, revert to default spot
    if (selectedSpotId === spotId) {
      setSelectedSpotId(DEFAULT_SPOTS[0].id);
    }
  };

  const handleUpdateSpotLocation = async (spotId: string, lat: number, lng: number) => {
    const existingSaved = user.savedSpots || [];
    const target = existingSaved.find(s => s.id === spotId);
    if (target) {
      const updatedSaved = existingSaved.map(s => s.id === spotId ? { ...s, lat, lng } : s);
      await handleUpdateProfile({ ...user, savedSpots: updatedSaved });
    }
  };

  const handleLogin = async () => {
    try {
      await signInWithGoogleSmart();
    } catch (error) {
      console.error('Login failed:', error);
    }
  };

  const handleTriggerQuickAction = async () => {
    // Quick action: switch to AI Tactical Coach and run live analysis
    setActiveTab('ai');
    if (!forecast[0]) return;
    setIsAdviceLoading(true);
    try {
      const res = await getSurfAdvice(user, selectedSpot, pickNow(forecast) || forecast[0], []);
      setAdvice(res);
    } catch (e) {
      console.error(e);
    } finally {
      setIsAdviceLoading(false);
    }
  };

  // Het blok dat het dichtst bij nu ligt (de reeks begint om 00:00 van vandaag).
  const currentForecastData = pickNow(forecast);

  return (
    <div className="min-h-screen bg-[color:var(--tide-paper)] text-slate-800 font-sans antialiased overflow-x-hidden selection:bg-cyan-500 selection:text-slate-950">
      
      {/* Background Soft Coastal Atmospheric Gradients */}

      {/* Main Responsive App Container */}
      <div className="relative z-10 w-full max-w-4xl lg:max-w-5xl mx-auto px-2 sm:px-4 py-2 sm:py-5 pb-40">
        
        {/* Tactical App Top Bar in Crisp Light Theme */}
        <header className="sticky top-0 z-40 px-2 py-3 mb-2 flex items-center justify-between border-b" style={{ background: 'var(--tide-paper)', borderColor: 'var(--tide-line)' }}>
          
          {/* Logo & Spot Quick Selector */}
          <div className="flex items-center gap-3">
            <button onClick={() => { setActiveTab('forecast'); window.scrollTo({ top: 0 }); }} aria-label="Noordzeesurf, naar Vandaag" className="cursor-pointer shrink-0 flex">
              <BrandMark height={30} />
            </button>

            <div className="relative group flex items-center gap-1.5">
              <div className="flex items-center gap-1.5 cursor-pointer">
                <span className="tide-mono text-[12px] truncate max-w-[130px] sm:max-w-none" style={{ color: 'var(--tide-sea)' }}>
                  {selectedSpot.name}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-cyan-600 group-hover:translate-y-0.5 transition-transform" />
              </div>
              <select
                value={selectedSpotId}
                onChange={(e) => {
                  if (e.target.value === '__NEW_SPOT__') {
                    setNewSpotInitialCoords(null);
                    setIsAddSpotModalOpen(true);
                  } else {
                    setSelectedSpotId(e.target.value);
                  }
                }}
                className="absolute inset-0 opacity-0 cursor-pointer w-full"
                aria-label="Kies Noordzee surfspot"
              >
                {allSpots.map((spot) => {
                  const isCustom = spot.id.startsWith('custom-') || spot.id.startsWith('shared-');
                  return (
                    <option key={spot.id} value={spot.id} className="bg-white text-slate-900 font-sans text-xs">
                      {spot.name} {isCustom ? '★ (Eigen Spot)' : ''}
                    </option>
                  );
                })}
                <option value="__NEW_SPOT__" className="bg-cyan-50 text-cyan-900 font-bold text-xs">
                  ➕ Nieuwe spot aanmaken...
                </option>
              </select>
            </div>

            <h1 className="sr-only">nzsurf - Noordzee Surf Voorspelling & Live Golfhoogte</h1>
          </div>

          {/* Top Right Quick Controls */}
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                setNewSpotInitialCoords(null);
                setIsAddSpotModalOpen(true);
              }}
              className="w-10 h-10 rounded-full border grid place-items-center cursor-pointer"
              style={{ borderColor: 'var(--tide-line)', color: 'var(--tide-ink)' }}
              title="Nieuwe surfspot toevoegen" aria-label="Nieuwe surfspot toevoegen"
            >
              <Plus className="w-4 h-4" />
            </button>

            {authUser ? (
              <button 
                onClick={() => setActiveTab('profile')}
                className="w-10 h-10 rounded-full border flex items-center justify-center overflow-hidden cursor-pointer"
                style={{ borderColor: 'var(--tide-ink)' }} aria-label="Ik"
              >
                {authUser.photoURL ? (
                  <img src={authUser.photoURL} alt="" className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                ) : (
                  <UserIcon className="w-4 h-4 text-slate-700" />
                )}
              </button>
            ) : (
              <button
                onClick={handleLogin}
                className="min-h-[40px] px-4 rounded-full text-[15px] font-semibold cursor-pointer"
                style={{ background: 'var(--tide-ink)', color: 'var(--tide-sand)' }}
              >
                Inloggen
              </button>
            )}
          </div>
        </header>

        {/* Main Content View Switcher */}
        <main className="space-y-5">
          {auditPrompt !== 'hidden' && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
              {auditPrompt === 'ask' ? (
                <>
                  <span><b>Audit:</b> {auditDue.collect && auditDue.webcam ? 'Surfline ophalen en de webcam Maasvlakte meten (60 s)?' : auditDue.webcam ? 'Webcam Maasvlakte meten (60 s)? Het is nu licht.' : 'Surfline van vandaag ophalen?'} Er opent kort een browservenster.</span>
                  <span className="flex shrink-0 gap-2">
                    <button onClick={runAuditCollect} className="px-3 py-1.5 rounded-full font-bold bg-slate-900 text-white cursor-pointer">Ophalen</button>
                    <button onClick={skipAuditCollect} className="px-2 py-1.5 font-bold text-amber-800 cursor-pointer">Niet nu</button>
                  </span>
                </>
              ) : auditPrompt === 'busy' ? (
                <span>Audit: {auditBusy || 'bezig…'}</span>
              ) : (
                <>
                  <span className="font-mono">{auditPrompt}</span>
                  <button onClick={() => setAuditPrompt('hidden')} className="shrink-0 px-2 py-1.5 font-bold text-amber-800 cursor-pointer">Sluiten</button>
                </>
              )}
            </div>
          )}
          {previewSpotId && selectedSpotId === previewSpotId && !savedSpotIds.has(previewSpotId) && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-cyan-200 bg-cyan-50 px-4 py-3 text-sm text-cyan-900">
              <span>Je bekijkt <b>{selectedSpot.name}</b>. Deze spot staat nog niet in je lijst.</span>
              <button
                onClick={() => handleAdoptSpot(previewSpotId)}
                className="shrink-0 flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-bold bg-slate-900 text-white hover:bg-cyan-600 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Toevoegen
              </button>
            </div>
          )}
          <Suspense fallback={<div className="py-16 text-center text-xs font-mono text-slate-400">Laden…</div>}>
          <AnimatePresence mode="wait">
            {/* View 1: Tactical Dashboard / Swell (Frame 00:00 in Light Theme) */}
            {activeTab === 'forecast' && (
              <motion.div
                key="dashboard"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
              >
                <TacticalDashboard 
                  spot={selectedSpot}
                  currentForecast={currentForecastData}
                  forecasts={forecast}
                  isForecastLoading={isForecastLoading}
                  forecastError={forecastError}
                  forecastStaleAt={forecastStaleAt}
                  onRetryForecast={() => setForecastReload(n => n + 1)}
                  user={user}
                  isLoggedIn={!!authUser}
                  onSelectForecastHour={async (selectedHourData) => {
                    setSelectedForecastHour(selectedHourData);
                    setIsAdviceModalOpen(true);
                    setIsAdviceLoading(true);
                    try {
                      const nearby = allSpots.filter(s => s.id !== selectedSpot.id);
                      const res = await getSurfAdvice(user, selectedSpot, selectedHourData, nearby);
                      setAdvice(res);
                    } catch (e) {
                      console.error(e);
                    } finally {
                      setIsAdviceLoading(false);
                    }
                  }}
                  onOpenSessionWindow={() => setActiveTab('window')}
                  onOpenAICoach={() => setActiveTab('ai')}
                  onOpenMap={() => setActiveTab('spots')}
                  onOpenProfile={() => setActiveTab('profile')}
                  allSpots={allSpots}
                  onSelectSpot={(id) => { setSelectedSpotId(id); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
                  onOpenWeek={() => { setActiveTab('week'); window.scrollTo({ top: 0 }); }}
                  algoNote={forecastAlgo}
                />
              </motion.div>
            )}

            {/* Week: per dag wanneer het werkt, met alle cijfers eronder */}
            {activeTab === 'week' && (
              <motion.div key="week" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -10 }} transition={{ duration: 0.2 }}>
                <WeekView
                  spot={selectedSpot} forecasts={forecast} user={user} isLoggedIn={!!authUser}
                  onSelectHour={async (selectedHourData) => {
                    setSelectedForecastHour(selectedHourData);
                    setIsAdviceModalOpen(true);
                    setIsAdviceLoading(true);
                    try {
                      const nearby = allSpots.filter(s => s.id !== selectedSpot.id);
                      setAdvice(await getSurfAdvice(user, selectedSpot, selectedHourData, nearby));
                    } catch (e) { console.error(e); } finally { setIsAdviceLoading(false); }
                  }}
                  onOpenProfile={() => setActiveTab('profile')}
                />
              </motion.div>
            )}

            {/* Kust: spots langs de kustlijn met hun beste moment vandaag */}
            {activeTab === 'spots' && (
              <motion.div key="coast" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -10 }} transition={{ duration: 0.2 }}>
                <CoastView
                  spot={selectedSpot} forecast={forecast} spots={allSpots} user={user} isLoggedIn={!!authUser}
                  onSelectSpot={(id) => { setSelectedSpotId(id); setActiveTab('forecast'); window.scrollTo({ top: 0 }); }}
                  onOpenMap={() => setActiveTab('map')}
                />
              </motion.div>
            )}

            {/* Kaart (vanuit Kust): de interactieve kaart met alle spots */}
            {activeTab === 'map' && (
              <motion.div
                key="map"
                initial={{ opacity: 0, scale: 0.98 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.98 }}
                transition={{ duration: 0.2 }}
              >
                <SpotMap 
                  spots={allSpots}
                  selectedSpotId={selectedSpotId}
                  onSelectSpot={(id) => {
                    setSelectedSpotId(id);
                  }}
                  onCustomSpot={(lat, lng) => {
                    setNewSpotInitialCoords({ lat, lng });
                    setIsAddSpotModalOpen(true);
                  }}
                  onOpenAddSpot={() => {
                    setNewSpotInitialCoords(null);
                    setIsAddSpotModalOpen(true);
                  }}
                  onUpdateSpotLocation={handleUpdateSpotLocation}
                  onDeleteSpot={handleDeleteSpot}
                  forecasts={{ [selectedSpotId]: forecast[0] }}
                  userCoords={userCoords}
                />
                <div className="mt-4">
                  <KnownSpots
                    savedIds={savedSpotIds}
                    selectedSpotId={selectedSpotId}
                    onAdd={handleAdoptSpot}
                    onSelect={(id) => setSelectedSpotId(id)}
                  />
                </div>
              </motion.div>
            )}

            {/* View 3: Best Session Window Matcher (Frame 00:03 in Light Theme) */}
            {activeTab === 'window' && (
              <motion.div
                key="window"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
              >
                <TacticalSessionWindow 
                  spot={selectedSpot}
                  currentForecast={currentForecastData}
                  user={user}
                  onOpenAICoach={() => setActiveTab('ai')}
                  onOpenQuiver={() => setActiveTab('profile')}
                />
              </motion.div>
            )}

            {/* View 4: AI Tactical Coach & Hour-by-Hour Analysis (Frame 00:05 in Light Theme) */}
            {activeTab === 'ai' && (
              <motion.div
                key="ai"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
              >
                <TacticalAICoach 
                  spot={selectedSpot}
                  currentForecast={currentForecastData}
                  user={user}
                  onOpenQuiver={() => setActiveTab('profile')}
                />
              </motion.div>
            )}

            {/* View 5: Rider Profile & Quiver (Frame 00:02 in Light Theme) */}
            {activeTab === 'profile' && (
              <motion.div
                key="profile"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
              >
                <div className="flex justify-center pt-2 pb-6"><BrandWordmark height={30} /></div>
                {/* Meer: wat niet in de hoofdbalk zit */}
                <nav aria-label="Meer" className="grid grid-cols-2 gap-2 mb-5">
                  {([
                    ['community', 'Community', 'Berichten van surfers'],
                    ['weather', 'Weer & modellen', 'Alle weermodellen'],
                    ['ai', 'AI-coach', 'Vraag om advies'],
                    ['window', 'Sessievenster', 'Meldingen bij goede surf'],
                  ] as const).map(([id, label, sub]) => (
                    <button key={id} onClick={() => setActiveTab(id)}
                      className="text-left min-h-[64px] rounded-2xl bg-white border border-slate-200 px-4 py-3 hover:border-cyan-400 cursor-pointer">
                      <span className="block text-[15px] font-semibold text-slate-900">{label}</span>
                      <span className="block text-[13px] text-slate-500">{sub}</span>
                    </button>
                  ))}
                </nav>
                <ProfileSettings 
                  user={user}
                  onUpdate={handleUpdateProfile}
                  allSpots={allSpots}
                  currentForecast={currentForecastData || forecast[0]}
                  forecastHours={forecast}
                  onShareSpot={(spot) => console.log('Share spot', spot)}
                  onOpenAddSpot={() => {
                    setNewSpotInitialCoords(null);
                    setIsAddSpotModalOpen(true);
                  }}
                  onDeleteSpot={handleDeleteSpot}
                  onSelectSpot={(id) => setSelectedSpotId(id)}
                  selectedSpotId={selectedSpotId}
                />
              </motion.div>
            )}

            {/* View 6: Weather Atmosphere Models */}
            {activeTab === 'weather' && (
              <motion.div
                key="weather"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
              >
                <WeatherPanel spot={selectedSpot} />
              </motion.div>
            )}

            {/* View 7: Community Feed */}
            {activeTab === 'community' && (
              <motion.div
                key="community"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
              >
                <CommunitySection />
              </motion.div>
            )}

            {/* View 8: Spot Report */}
            {activeTab === 'report' && (
              <motion.div
                key="report"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
              >
                <SpotReportComponent 
                  spots={allSpots}
                  currentForecasts={{ [selectedSpotId]: forecast[0] }}
                  initialSpotId={selectedSpotId}
                  onComplete={() => setActiveTab('forecast')}
                  user={user}
                />
              </motion.div>
            )}
          </AnimatePresence>
          </Suspense>
        </main>

        {/* Regional SEO Guide & Spot Navigation: alleen op de website (vindbaarheid), niet in de app */}
        {!Capacitor.isNativePlatform() && <RegionalSeoGuide 
          spots={allSpots}
          selectedSpotId={selectedSpotId}
          onSelectSpot={(spotId) => setSelectedSpotId(spotId)}
        />}

        {/* Tactical Bottom Navigation with (+) Quick Action Button */}
        <TacticalBottomNav 
          activeTab={activeTab as TacticalTab}
          onSelectTab={(tab) => setActiveTab(tab)}
          onReport={() => { setActiveTab('report'); window.scrollTo({ top: 0 }); }}
          showReport={activeTab === 'forecast' || activeTab === 'week' || activeTab === 'spots'}
        />
      </div>

      {/* Auxiliary Modals */}
      <LocationPermissionModal 
        isOpen={isPermissionModalOpen}
        onClose={() => setIsPermissionModalOpen(false)}
        onGrant={() => setIsPermissionModalOpen(false)}
        reason={permissionReason}
      />

      {mountFeedbackModal && (
        <Suspense fallback={null}>
          <FeedbackModal 
            isOpen={isFeedbackOpen}
            onClose={() => setIsFeedbackOpen(false)}
          />
        </Suspense>
      )}

      <BetaNoticeModal 
        isOpen={isBetaNoticeOpen}
        onClose={() => setIsBetaNoticeOpen(false)}
      />

      {mountAdviceModal && (
        <Suspense fallback={null}>
          <AdviceModal 
            advice={advice}
            isOpen={isAdviceModalOpen}
            onClose={() => {
              setIsAdviceModalOpen(false);
              setAdvice(null);
              setSelectedForecastHour(null);
            }}
            spot={selectedSpot}
            user={user}
            forecast={selectedForecastHour || currentForecastData}
            allForecastData={forecast}
            loading={isAdviceLoading}
            onSelectForecastHour={async (h) => {
              setSelectedForecastHour(h);
              setAdvice(null);
              setIsAdviceLoading(true);
              try {
                const nearby = allSpots.filter(s => s.id !== selectedSpot.id);
                const res = await getSurfAdvice(user, selectedSpot, h, nearby);
                setAdvice(res);
              } catch (e) {
                console.error(e);
              } finally {
                setIsAdviceLoading(false);
              }
            }}
            onRequestAdvice={async (hourData) => {
              if (!hourData && !selectedForecastHour && !currentForecastData) return;
              setIsAdviceLoading(true);
              try {
                const targetHour = hourData || selectedForecastHour || currentForecastData!;
                const nearby = allSpots.filter(s => s.id !== selectedSpot.id);
                const res = await getSurfAdvice(user, selectedSpot, targetHour, nearby);
                setAdvice(res);
              } catch (e) {
                console.error(e);
              } finally {
                setIsAdviceLoading(false);
              }
            }}
          />
        </Suspense>
      )}

      {mountAddSpotModal && (
        <Suspense fallback={null}>
          <AddSpotModal
            isOpen={isAddSpotModalOpen}
            onClose={() => {
              setIsAddSpotModalOpen(false);
              setNewSpotInitialCoords(null);
            }}
            onAddSpot={handleAddSpot}
            initialCoords={newSpotInitialCoords}
            isLoggedIn={!!authUser}
          />
        </Suspense>
      )}
    </div>
  );
}
