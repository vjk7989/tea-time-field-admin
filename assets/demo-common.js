/* Prototype layer shared by both sites: toast, login, sign-out, reset, photo lightbox with map, GitHub read sync. Vanilla JS. */
(function () {
  "use strict";
  var script = document.currentScript;
  var FA = (window.FA = {});
  FA.site = script.getAttribute("data-site");
  FA.root = script.src.replace(/assets\/demo-common\.js.*$/, "");
  FA.AUTH_KEY = "fa-demo-" + FA.site;
  FA.GH = { repo: "vjk7989/tea-time-field-user", branch: "demo-data", api: "https://api.github.com/repos/vjk7989/tea-time-field-user", raw: "https://raw.githubusercontent.com/vjk7989/tea-time-field-user" };

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  FA.$ = $; FA.$$ = $$;
  FA.esc = function (t) { return String(t == null ? "" : t).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  FA.el = function (html) { var d = document.createElement("div"); d.innerHTML = html.trim(); return d.firstElementChild; };
  FA.data = fetch(FA.root + "assets/demo-data.json").then(function (r) { return r.json(); }).catch(function () { return {}; });

  /* ---------- time / number helpers (IST) ---------- */
  function parts(iso, o) {
    var out = {};
    new Intl.DateTimeFormat("en-GB", Object.assign({ timeZone: "Asia/Kolkata", hour12: false }, o)).formatToParts(new Date(iso)).forEach(function (p) { out[p.type] = p.value; });
    return out;
  }
  FA.istDate = function (iso) { if (!isFinite(Date.parse(iso))) return ""; var p = parts(iso, { year: "numeric", month: "2-digit", day: "2-digit" }); return p.year + "-" + p.month + "-" + p.day; };
  FA.istHM = function (iso) { var p = parts(iso, { hour: "2-digit", minute: "2-digit" }); return p.hour.replace("24", "00") + ":" + p.minute; };
  FA.istHMS = function (iso) { var p = parts(iso, { hour: "2-digit", minute: "2-digit", second: "2-digit" }); return p.hour.replace("24", "00") + ":" + p.minute + ":" + p.second + " IST"; };
  FA.istLong = function (iso) { var p = parts(iso, { day: "numeric", month: "short", year: "numeric" }); return p.day + " " + p.month + " " + p.year + ", " + FA.istHMS(iso); };
  FA.inr = function (n) { return "₹" + Number(n || 0).toLocaleString("en-IN"); };
  FA.dist = function (a, b, c, d) {
    var R = 6371000, rad = Math.PI / 180, dl = (c - a) * rad, dn = (d - b) * rad;
    var x = Math.sin(dl / 2) * Math.sin(dl / 2) + Math.cos(a * rad) * Math.cos(c * rad) * Math.sin(dn / 2) * Math.sin(dn / 2);
    return 2 * R * Math.asin(Math.sqrt(x));
  };
  FA.uuid = function () { return crypto.randomUUID ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = (Math.random() * 16) | 0; return (c === "x" ? r : (r & 3) | 8).toString(16); }); };

  /* ---------- toast ---------- */
  var toastTimer;
  FA.toast = function (msg, ms) {
    var t = $(".fa-toast");
    if (!t) { t = document.createElement("div"); t.className = "fa-toast"; t.setAttribute("role", "status"); document.body.appendChild(t); }
    t.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.remove(); }, ms || 2800);
  };

  // keep content below the (possibly two-line) banner
  function fitBanner() { var b = $("[data-demo-banner]"); if (b) document.body.style.marginTop = b.offsetHeight + "px"; }
  fitBanner(); window.addEventListener("resize", fitBanner);

  /* ---------- reset demo + sign out ---------- */
  FA.resetAll = function () {
    Object.keys(localStorage).forEach(function (k) { if (k.indexOf("fa-") === 0 && k !== "fa-gh-token") localStorage.removeItem(k); });
    try { if (FA.closeDb) FA.closeDb(); indexedDB.deleteDatabase("fa-field-demo"); } catch (e) { /* ignore */ }
  };
  document.addEventListener("click", function (e) {
    var r = e.target.closest("[data-demo-reset]");
    if (r) {
      e.preventDefault();
      FA.resetAll();
      FA.toast("Demo reset. Local data cleared.");
      setTimeout(function () { location.href = FA.root + "index.html"; }, 700);
      return;
    }
    var b = e.target.closest("button, a");
    if (b && /^\s*sign out\s*$/i.test(b.textContent)) {
      e.preventDefault();
      localStorage.removeItem(FA.AUTH_KEY);
      location.href = FA.root + "index.html";
    }
  });

  /* ---------- login (both sites) ---------- */
  FA.initLogin = function (cfg) {
    var u = $("#login-user"), p = $("#login-pass");
    if (!u || !p) return false;
    var form = u.closest("form"), btn = form.querySelector("button");
    var label = btn.textContent;
    form.noValidate = true;
    btn.type = "submit";
    var test = document.createElement("button");
    test.type = "button"; test.className = "demo-secondary-btn"; test.textContent = "Use test credentials";
    btn.insertAdjacentElement("afterend", test);
    function clearErr() { var e = $("[data-demo-err]", form); if (e) e.remove(); }
    function showErr(msg) {
      clearErr();
      var e = FA.el('<p role="alert" data-demo-err class="text-sm font-medium text-destructive"></p>');
      e.textContent = msg; btn.insertAdjacentElement("beforebegin", e);
    }
    function signIn() {
      btn.disabled = true; test.disabled = true; btn.textContent = "Signing in…";
      setTimeout(function () { localStorage.setItem(FA.AUTH_KEY, "1"); location.href = FA.root + cfg.home; }, 700);
    }
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!u.value.trim() || !p.value) { showErr("Enter your username and password."); return; }
      clearErr(); signIn();
    });
    function type(input, text) {
      return new Promise(function (res) {
        var i = 0; input.value = "";
        (function step() { if (i >= text.length) return res(); input.value += text[i++]; setTimeout(step, 35); })();
      });
    }
    test.addEventListener("click", function () {
      clearErr(); test.disabled = true;
      type(u, cfg.user).then(function () { return type(p, cfg.pass); }).then(function () { setTimeout(signIn, 400); });
    });
    btn.dataset.label = label;
    return true;
  };

  /* ---------- photo lightbox with map ---------- */
  var lb, lbMap, lbItems, lbIdx, lbReturnFocus, lbTimer;
  FA.openPhotos = function (items, idx) {
    lbItems = items; lbIdx = idx || 0; lbReturnFocus = document.activeElement;
    if (!lb) {
      lb = FA.el('<div class="fa-lb" role="dialog" aria-modal="true" aria-label="Photo details"><div class="fa-lb-bg"></div><div class="fa-lb-panel">' +
        '<button class="fa-lb-close" type="button" aria-label="Close">✕</button>' +
        '<div class="fa-lb-imgwrap"><button class="fa-lb-nav fa-lb-prev" type="button" aria-label="Previous photo">‹</button><img class="fa-lb-img" alt=""><button class="fa-lb-nav fa-lb-next" type="button" aria-label="Next photo">›</button><span class="fa-lb-count"></span></div>' +
        '<div class="fa-lb-side"><h3 class="fa-lb-title"></h3><dl class="fa-lb-meta"></dl><div class="fa-lb-map" id="fa-lb-map"></div></div></div></div>');
      lb.addEventListener("click", function (e) {
        if (e.target.classList.contains("fa-lb-bg") || e.target === lb) FA.closePhotos();
        else if (e.target.closest(".fa-lb-close")) FA.closePhotos();
        else if (e.target.closest(".fa-lb-prev")) step(-1);
        else if (e.target.closest(".fa-lb-next")) step(1);
      });
    }
    document.body.appendChild(lb);
    render();
    $(".fa-lb-close", lb).focus();
  };
  FA.closePhotos = function () {
    if (!lb || !lb.parentNode) return;
    clearTimeout(lbTimer);
    if (lbMap) { lbMap.remove(); lbMap = null; }
    lb.remove();
    if (lbReturnFocus && lbReturnFocus.focus) lbReturnFocus.focus();
  };
  document.addEventListener("keydown", function (e) {
    if (!lb || !lb.parentNode) return;
    if (e.key === "Escape") { e.stopPropagation(); FA.closePhotos(); }
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
  }, true);
  function step(d) { if (lbItems.length < 2) return; lbIdx = (lbIdx + d + lbItems.length) % lbItems.length; render(); }
  function render() {
    var it = lbItems[lbIdx], multi = lbItems.length > 1;
    $(".fa-lb-img", lb).src = it.src; $(".fa-lb-img", lb).alt = it.label || "Photo";
    $(".fa-lb-prev", lb).style.display = $(".fa-lb-next", lb).style.display = $(".fa-lb-count", lb).style.display = multi ? "" : "none";
    $(".fa-lb-count", lb).textContent = lbIdx + 1 + " / " + lbItems.length;
    $(".fa-lb-title", lb).textContent = it.label || "Photo";
    var rows = [];
    function row(k, v) { if (v != null && v !== "") rows.push("<dt>" + k + "</dt><dd>" + FA.esc(v) + "</dd>"); }
    row("Officer", it.officer); row("Shop", it.shop);
    row("Taken", it.takenAt ? FA.istLong(it.takenAt) : "");
    var hasPt = it.lat != null && it.lng != null && isFinite(it.lat) && isFinite(it.lng);
    if (hasPt) row("Lat, Lng", Number(it.lat).toFixed(6) + ", " + Number(it.lng).toFixed(6));
    row("Accuracy", it.acc != null ? "±" + Math.round(it.acc) + " m" + (it.approx ? " (approximate)" : "") : "");
    var d = it.ref && hasPt ? FA.dist(it.lat, it.lng, it.ref.lat, it.ref.lng) : null;
    if (d != null) row("From " + it.ref.label.toLowerCase().replace(" location", ""), Math.round(d) + " m");
    $(".fa-lb-meta", lb).innerHTML = rows.join("");
    var mapEl = $(".fa-lb-map", lb);
    if (lbMap) { lbMap.remove(); lbMap = null; }
    if (!window.L) { mapEl.textContent = "Map unavailable offline"; return; }
    if (!hasPt) { mapEl.textContent = "No location recorded"; return; }
    var L = window.L, pt = [Number(it.lat), Number(it.lng)];
    lbMap = L.map(mapEl, { zoomControl: true, attributionControl: true }).setView(pt, 17, { animate: false });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(lbMap);
    var icon = function (c) { return L.divIcon({ className: "", html: '<div class="fa-pin ' + c + '"></div>', iconSize: [18, 18], iconAnchor: [9, 18] }); };
    L.marker(pt, { icon: icon("photo"), title: "Photo location" }).addTo(lbMap).bindTooltip("Photo taken here");
    if (it.ref && d != null && d > 1) {
      var rp = [Number(it.ref.lat), Number(it.ref.lng)];
      L.marker(rp, { icon: icon("ref"), title: it.ref.label }).addTo(lbMap).bindTooltip(it.ref.label + " (" + Math.round(d) + " m away)");
      L.polyline([pt, rp], { color: "#475569", weight: 2, dashArray: "5 6" }).addTo(lbMap);
      lbMap.fitBounds([pt, rp], { padding: [30, 30], maxZoom: 18, animate: false });
    }
    clearTimeout(lbTimer);
    lbTimer = setTimeout(function () { if (lbMap) lbMap.invalidateSize({ animate: false }); }, 60);
  }

  /* ---------- GitHub read sync (no token): commits ETag poll -> tree -> raw files ---------- */
  var CACHE = "fa-gh-cache-" + FA.site;
  var num = function (x) { var n = Number(x); return x != null && x !== "" && isFinite(n) ? n : null; };
  /** Repairs a visit read from GitHub (or the cache); null when it cannot be repaired (no id or no valid time). */
  function normVisit(v) {
    if (!v || typeof v !== "object" || typeof v.id !== "string" || !v.id) return null;
    var t = Date.parse(v.at);
    if (!isFinite(t)) return null;
    var at = new Date(t).toISOString(), o = v.officer;
    var oname = o && typeof o === "object" ? o.name : typeof o === "string" ? o : "";
    var out = Object.assign({}, v, {
      at: at, officer: { id: (o && typeof o === "object" && o.id) || null, name: String(oname || "Unknown officer") },
      shop: String(v.shop == null ? "" : v.shop), shopkeeper: String(v.shopkeeper == null ? "" : v.shopkeeper), phone: String(v.phone == null ? "" : v.phone), area: String(v.area == null ? "" : v.area),
      outcome: v.outcome === "order" ? "order" : "not_converted", notes: String(v.notes == null ? "" : v.notes), reason: String(v.reason == null ? "" : v.reason),
      value: num(v.value), lat: num(v.lat), lng: num(v.lng), acc: num(v.acc),
    });
    out.photos = (Array.isArray(v.photos) ? v.photos : []).filter(function (p) { return p && typeof p === "object" && typeof p.file === "string" && p.file; }).map(function (p) {
      var pt = Date.parse(p.takenAt);
      return Object.assign({}, p, { kind: String(p.kind || "photo"), label: String(p.label || p.kind || "Photo"), lat: num(p.lat) != null ? num(p.lat) : out.lat, lng: num(p.lng) != null ? num(p.lng) : out.lng, acc: num(p.acc), takenAt: isFinite(pt) ? new Date(pt).toISOString() : at });
    });
    return out;
  }
  FA.normVisit = normVisit;
  function loadCache() {
    var c; try { c = JSON.parse(localStorage.getItem(CACHE)) || {}; } catch (e) { c = {}; }
    var clean = {};
    Object.keys(c.visits && typeof c.visits === "object" ? c.visits : {}).forEach(function (k) { var v = normVisit(c.visits[k]); if (v) { v._sha = c.visits[k]._sha; clean[v.id] = v; } });
    c.visits = clean;
    return c;
  }
  FA.cachedVisits = function () { var c = loadCache(); return Object.keys(c.visits).map(function (k) { return c.visits[k]; }); };
  FA.photoUrl = function (v, ph) { return FA.GH.raw + "/" + v._sha + "/" + ph.file; };
  var changed = false, chip, truncated = false, pausedUntil = 0, pollN = 0, pollDone = false, listeners = [], timer;
  function setChip(on) {
    if (!on && truncated) on = true;
    if (on && !chip) { chip = document.createElement("div"); chip.className = "fa-chip"; chip.textContent = "live sync paused"; document.body.appendChild(chip); }
    if (!on && chip) { chip.remove(); chip = null; }
  }
  function backoff(r) {
    var ms = 5 * 60000, ra = Number(r.headers.get("retry-after")), reset = Number(r.headers.get("x-ratelimit-reset"));
    if (isFinite(ra) && ra > 0 && r.headers.get("retry-after")) ms = ra * 1000;
    else if (isFinite(reset) && reset > 0 && r.headers.get("x-ratelimit-reset")) ms = Math.max(1000, reset * 1000 - Date.now());
    pausedUntil = Date.now() + ms;
  }
  function poll() {
    if (document.hidden || Date.now() < pausedUntil) return Promise.resolve();
    var c = loadCache(), headers = { Accept: "application/vnd.github+json" };
    if (c.etag) headers["If-None-Match"] = c.etag;
    var notify = !!c.sha || pollN > 0; pollN++; changed = false;
    return fetch(FA.GH.api + "/commits/" + FA.GH.branch, { headers: headers }).then(function (r) {
      if (r.status === 304) { setChip(false); return []; }
      if (r.status === 403 || r.status === 429) { backoff(r); setChip(true); return []; }
      if (!r.ok) { pausedUntil = Date.now() + 60000; if (r.status !== 404) setChip(true); return []; }
      var etag = r.headers.get("etag");
      return r.json().then(function (j) {
        setChip(false);
        if (j.sha === c.sha) return [];
        return fetch(FA.GH.api + "/git/trees/" + j.sha + "?recursive=1", { headers: { Accept: "application/vnd.github+json" } }).then(function (tr) {
          if (!tr.ok) { pausedUntil = Date.now() + 120000; setChip(true); return []; }
          return tr.json().then(function (tree) {
            if (tree.truncated) { truncated = true; setChip(true); console.warn("GitHub tree was truncated; some visits may be missing"); }
            var visits = c.visits, fresh = [];
            var files = (tree.tree || []).filter(function (t) { return /^visits\/[0-9a-f-]+\.json$/i.test(t.path) && !visits[t.path.replace(/^visits\/|\.json$/g, "")]; });
            return Promise.all(files.map(function (t) {
              return fetch(FA.GH.raw + "/" + j.sha + "/" + t.path).then(function (rr) { return rr.ok ? rr.json() : null; }).then(function (raw) {
                var v = normVisit(raw);
                if (v) { v._sha = j.sha; visits[v.id] = v; fresh.push(v); }
              }).catch(function () { /* retry on the next change */ });
            })).then(function () {
              localStorage.setItem(CACHE, JSON.stringify({ sha: j.sha, etag: etag, visits: visits }));
              changed = true;
              return notify ? fresh : [];
            });
          });
        });
      });
    }).catch(function () { pausedUntil = Date.now() + 60000; setChip(true); return []; }).then(function (fresh) {
      var first = !pollDone;
      pollDone = true;
      if (first || changed || fresh.length) emit(fresh); // no re-render when nothing changed
    });
  }
  function emit(fresh) {
    var all = FA.cachedVisits();
    listeners.forEach(function (fn) {
      try { fn(all, fresh, pollDone); } catch (e) { console.error("sync listener failed", e); }
    });
  }
  /** cb(allVisits, newVisits, pollDone) runs now with cached data, then after every poll. */
  FA.syncStart = function (cb) {
    listeners.push(cb);
    try { cb(FA.cachedVisits(), [], pollDone); } catch (e) { console.error("sync listener failed", e); }
    if (!timer) {
      poll(); timer = setInterval(poll, 20000);
      document.addEventListener("visibilitychange", function () { if (!document.hidden) poll(); });
    }
  };
  FA.syncNow = function () { pausedUntil = 0; return poll(); };
})();
