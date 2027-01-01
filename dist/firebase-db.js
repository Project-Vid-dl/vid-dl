// ─────────────────────────────────────────────
// FIREBASE DATABASE SETUP (lazy-loaded)
// ─────────────────────────────────────────────
// Firebase is loaded with dynamic import() instead of static top-level imports
// so the app's module graph resolves instantly at startup. Static CDN imports
// block the whole WebView from becoming interactive until the remote modules
// are fetched, which made the window unclickable for 1-5 seconds on launch.
// The SDK is fetched lazily in the background the first time a Firebase call
// is actually made, so it never delays first paint or event wiring.

import { invoke } from "./vendor/core.js";

// Firebase Configuration
const firebaseConfig = {
  apiKey: "AIzaSyBD0K3KSQiaJBQ6v5hucpR_2ozEoII7xcg",
  authDomain: "vid-dl-c2107.firebaseapp.com",
  projectId: "vid-dl-c2107",
  storageBucket: "vid-dl-c2107.firebasestorage.app",
  messagingSenderId: "507610561016",
  appId: "1:507610561016:web:a51063ff5a2ff08c66fe0d",
  measurementId: "G-2CLG9Q5X68"
};

let _firebasePromise = null;

/**
 * Lazy Firebase SDK loader. Returns a promise that resolves to the Firestore
 * API surface once (cached). Concurrent callers share the same initialization.
 */
function getFirebase() {
  if (!_firebasePromise) {
    _firebasePromise = (async () => {
      const { initializeApp } = await import("https://www.gstatic.com/firebasejs/10.7.0/firebase-app.js");
      const {
        getFirestore,
        doc,
        setDoc,
        getDoc,
        updateDoc,
        increment,
        Timestamp,
        runTransaction
      } = await import("https://www.gstatic.com/firebasejs/10.7.0/firebase-firestore.js");
      const app = initializeApp(firebaseConfig);
      const db = getFirestore(app);
      return { db, doc, setDoc, getDoc, updateDoc, increment, Timestamp, runTransaction };
    })();
  }
  return _firebasePromise;
}

// ─────────────────────────────────────────────
// DEVICE ID MANAGEMENT
// ─────────────────────────────────────────────

// Device ID is stored in the platform-specific Vid-dl data directory (managed by Rust),
// NOT localStorage — localStorage is wiped on uninstall along with the rest
// of the webview profile, which meant every reinstall created a brand new
// Firebase user doc for the same physical device. Cached in memory after
// the first lookup so repeated calls in the same session don't re-invoke.
let _cachedDeviceId = null;

let _updateConfigPromise = null;
let _legacyNoticePromise = null;

/**
 * Get or create the persistent device ID (stored by Rust in the platform data directory).
 * One-time migration: if an old localStorage device id exists from a
 * previous version of the app, it's reused here instead of generating a
 * new one, so existing users don't get orphaned from their Firebase doc
 * the first time they run this updated version.
 */
export async function getDeviceId() {
  if (_cachedDeviceId) return _cachedDeviceId;

  try {

    const legacyId = localStorage.getItem("vid_dl_device_id");

    if (legacyId) {
      // Migrate: adopt the existing id into the persistent store, then stop
      // relying on localStorage for it going forward.
      const migrated = await invoke("adopt_device_id", { deviceId: legacyId });
      _cachedDeviceId = migrated;
      return migrated;
    }

    const id = await invoke("get_or_create_device_id");
    _cachedDeviceId = id;
    return id;

  } catch (err) {
    console.error("Error getting persistent device id, falling back to localStorage:", err);
    // Fallback so the app still functions if the Rust command is ever
    // unavailable, e.g. an older binary mismatch.
    let deviceId = localStorage.getItem("vid_dl_device_id");
    if (!deviceId) {
      deviceId = generateDeviceId();
      localStorage.setItem("vid_dl_device_id", deviceId);
    }
    _cachedDeviceId = deviceId;
    return deviceId;
  }
}

function generateDeviceId() {
  return "device_" + Date.now() + "_" + Math.random().toString(36).substr(2, 9);
}

// ─────────────────────────────────────────────
// USER REGISTRATION & CHECK
// ─────────────────────────────────────────────

/**
 * Register a new user in Firebase
 */
export async function registerUser(deviceId) {
  try {
    const { db, doc, setDoc, Timestamp } = await getFirebase();
    const userRef = doc(db, "users", deviceId);
    const createdAt = Timestamp.now();
    
    await setDoc(userRef, {
      device_id: deviceId,
      last_seen: Timestamp.now(),
      created_at: createdAt
    });
    
    console.log("User registered successfully:", deviceId);
    await invoke("set_user_registered").catch(err =>
      console.error("Failed to persist registration flag:", err)
    );
    await invoke("record_registration_timestamp", {
      timestamp: createdAt.toDate().toISOString(),
      newlyRegistered: true
    }).catch(err => console.error("Failed to persist the local registration date:", err));
    return true;
  } catch (err) {
    console.error("Error registering user:", err);
    return false;
  }
}

async function getUserRecord(deviceId) {
  const { db, doc, getDoc } = await getFirebase();
  const userRef = doc(db, "users", deviceId);
  const userSnap = await getDoc(userRef);
  return {
    exists: userSnap.exists(),
    createdAt: userSnap.exists() ? userSnap.data()?.created_at : null
  };
}

function registrationTimestampToIso(value) {
  if (value && typeof value.toDate === "function") {
    const date = value.toDate();
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return null;
}

/**
 * Check if user exists in Firebase
 */
export async function checkUserExists(deviceId) {
  try {
    return (await getUserRecord(deviceId)).exists;
  } catch (err) {
    console.error("Error checking user:", err);
    return false;
  }
}

/**
 * Initialize user on app startup
 */
export async function initializeUser() {
  try {
    const deviceId = await getDeviceId();
    const isRegistered = await invoke("is_user_registered").catch(() => false);
    
    console.log("Initializing user...");
    console.log("Device ID:", deviceId);
    console.log("Is registered (local):", isRegistered);
    
    if (!isRegistered) {
      // First time user - register in Firebase
      const userRecord = await getUserRecord(deviceId);
      
      if (!userRecord.exists) {
        console.log("First time user - registering in Firebase");
        await registerUser(deviceId);
      } else {
        console.log("User already exists in Firebase");
        await invoke("set_user_registered").catch(err =>
          console.error("Failed to persist registration flag:", err)
        );
        await invoke("record_registration_timestamp", {
          timestamp: registrationTimestampToIso(userRecord.createdAt),
          newlyRegistered: false
        }).catch(err => console.error("Failed to recover the local registration date:", err));
      }
    } else {
      const localTimestamp = await invoke("get_registration_timestamp").catch(err => {
        console.error("Failed to read the local registration date:", err);
        return null;
      });
      if (!localTimestamp) {
        try {
          const userRecord = await getUserRecord(deviceId);
          if (userRecord.exists) {
            await invoke("record_registration_timestamp", {
              timestamp: registrationTimestampToIso(userRecord.createdAt),
              newlyRegistered: false
            });
          }
        } catch (error) {
          console.error("Could not recover a historical registration date:", error);
        }
      }
    }
    
    // Update last seen on every app open
    await updateLastSeen(deviceId);
    
    console.log("User initialization complete");
    return deviceId;
  } catch (err) {
    console.error("Error initializing user:", err);
    return null;
  }
}

// ─────────────────────────────────────────────
// HELPER: EXTRACT DOMAIN FROM URL
// ─────────────────────────────────────────────

/**
 * Update user's last seen status
 */
export async function updateLastSeen(deviceId) {
  try {
    const { db, doc, updateDoc, Timestamp } = await getFirebase();
    const userRef = doc(db, "users", deviceId);
    
    await updateDoc(userRef, {
      last_seen: Timestamp.now()
    });
    
    console.log("Last seen timestamp updated");
    return true;
  } catch (err) {
    console.error("Error updating last seen:", err);
    return false;
  }
}

/**
 * Get user data from Firebase
 */
export async function getUserData(deviceId) {
  try {
    const { db, doc, getDoc } = await getFirebase();
    const userRef = doc(db, "users", deviceId);
    const userSnap = await getDoc(userRef);
    
    if (userSnap.exists()) {
      return userSnap.data();
    } else {
      console.log("User not found");
      return null;
    }
  } catch (err) {
    console.error("Error getting user data:", err);
    return null;
  }
}

// ─────────────────────────────────────────────
// VERSION MANAGEMENT
// ─────────────────────────────────────────────

async function loadUpdateConfig() {
  const { db, doc, getDoc } = await getFirebase();
  const configSnap = await getDoc(doc(db, "updates", "config"));

  if (configSnap.exists()) {
    const config = configSnap.data();
    const missingForce = config.force === undefined;
    const missingRecent = config.recent === undefined;
    const [forceSnap, recentSnap] = await Promise.all([
      missingForce ? getDoc(doc(db, "updates", "force")) : null,
      missingRecent ? getDoc(doc(db, "updates", "recent")) : null
    ]);
    return {
      force: missingForce ? (forceSnap?.exists() ? forceSnap.data() : null) : config.force,
      recent: missingRecent ? (recentSnap?.exists() ? recentSnap.data() : null) : config.recent,
      notices: config.notices ?? null,
      legacyNotice: config.notices === undefined
    };
  }

  const [forceSnap, recentSnap] = await Promise.all([
    getDoc(doc(db, "updates", "force")),
    getDoc(doc(db, "updates", "recent"))
  ]);
  return {
    force: forceSnap.exists() ? forceSnap.data() : null,
    recent: recentSnap.exists() ? recentSnap.data() : null,
    notices: null,
    legacyNotice: true
  };
}

function getUpdateConfig() {
  if (!_updateConfigPromise) {
    _legacyNoticePromise = null;
    _updateConfigPromise = loadUpdateConfig().catch(error => {
      _updateConfigPromise = null;
      throw error;
    });
  }
  return _updateConfigPromise;
}

async function loadLegacyNotice() {
  const { db, doc, getDoc } = await getFirebase();
  const noticeSnap = await getDoc(doc(db, "updates", "notices"));
  return noticeSnap.exists() ? noticeSnap.data() : null;
}

export async function getVersionInfo(type) {
  const config = await getUpdateConfig();
  if (type !== "force" && type !== "recent") {
    throw new Error(`Unknown update configuration type: ${type}`);
  }
  return config[type];
}

export async function getDeveloperNotice() {
  const config = await getUpdateConfig();
  let data = config.notices;
  if (data === null && config.legacyNotice) {
    if (!_legacyNoticePromise) {
      _legacyNoticePromise = loadLegacyNotice().catch(error => {
        _legacyNoticePromise = null;
        throw error;
      });
    }
    data = await _legacyNoticePromise;
  }
  if (!data) return null;

  return {
    availability: data.availability === true,
    notice: typeof data.notice === "string" ? data.notice.trim() : ""
  };
}

/**
 * Parse version string (e.g., "0.2.0") to object
 */
function parseVersion(versionStr) {
  const parts = versionStr.split('.');
  return {
    major: parseInt(parts[0], 10) || 0,
    minor: parseInt(parts[1], 10) || 0,
    patch: parseInt(parts[2], 10) || 0
  };
}

/**
 * Convert Firebase version object to comparable format
 */
function normalizeVersion(versionObj) {
  return {
    major: Number(versionObj.major) || 0,
    minor: Number(versionObj.minor) || 0,
    patch: Number(versionObj.patch) || 0
  };
}

/**
 * Compare two versions
 * Returns: -1 if v1 < v2, 0 if equal, 1 if v1 > v2
 */
function compareVersions(v1, v2) {
  if (v1.major !== v2.major) {
    return v1.major < v2.major ? -1 : 1;
  }
  if (v1.minor !== v2.minor) {
    return v1.minor < v2.minor ? -1 : 1;
  }
  if (v1.patch !== v2.patch) {
    return v1.patch < v2.patch ? -1 : 1;
  }
  return 0; // Equal
}

/**
 * Check if an update is needed
 * Returns object: { needsForceUpdate: bool, needsRecentUpdate: bool }
 */
export async function checkForUpdates(currentVersion) {
  try {
    console.log("Checking for updates... Current version:", currentVersion);
    
    const { force, recent } = await getUpdateConfig();
    
    console.log("Force version from DB:", force);
    console.log("Recent version from DB:", recent);
    
    const current = parseVersion(currentVersion);
    console.log("Parsed current version:", current);
    
    let needsForceUpdate = false;
    let needsRecentUpdate = false;
    
    // Check force update - properly handle when major/minor are 0
    if (force && (force.major !== undefined || force.minor !== undefined)) {
      const forceVersion = normalizeVersion({
        major: force.major !== undefined ? force.major : 0,
        minor: force.minor !== undefined ? force.minor : 0,
        patch: 0
      });
      
      console.log("Comparing current", current, "with force", forceVersion);
      
      if (compareVersions(current, forceVersion) < 0) {
        needsForceUpdate = true;
        console.log("✓ Force update available");
      }
    }
    
    // Check recent update (only if no force update needed)
    if (!needsForceUpdate && recent && (recent.major !== undefined || recent.minor !== undefined || recent.patch !== undefined)) {
      const recentVersion = normalizeVersion({
        major: recent.major !== undefined ? recent.major : 0,
        minor: recent.minor !== undefined ? recent.minor : 0,
        patch: recent.patch !== undefined ? recent.patch : 0
      });
      
      console.log("Comparing current", current, "with recent", recentVersion);
      
      if (compareVersions(current, recentVersion) < 0) {
        needsRecentUpdate = true;
        console.log("✓ Recent update available");
      }
    }
    
    console.log("Update check result:", { needsForceUpdate, needsRecentUpdate });
    
    return {
      needsForceUpdate,
      needsRecentUpdate,
      checkFailed: false,
      forceVersion: force,
      recentVersion: recent
    };
  } catch (err) {
    // Network/server failure — we genuinely don't know if an update exists.
    // Do NOT report "up to date"; surface checkFailed so callers can show a
    // proper "couldn't check" state instead of a false up-to-date message.
    console.error("Update check failed (offline or server error):", err);
    return {
      needsForceUpdate: false,
      needsRecentUpdate: false,
      checkFailed: true
    };
  }
}

// ─────────────────────────────────────────────
// EXPORTS
// ─────────────────────────────────────────────

// NOTE: `db` is intentionally not exported anymore — the Firestore instance
// is created lazily inside getFirebase() on first use.
