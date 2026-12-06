/* Admin prototype: login, photo lightbox, live map, list filters, visits from GitHub, toasts. */
(function () {
  "use strict";
  var FA = window.FA, $ = FA.$, $$ = FA.$$;
  // sample login for the public prototype (approved to be hard-coded here)
  if (FA.initLogin({ user: "meenakshi.iyer", pass: "demo-admin-2026", home: "home/index.html" })) return;

  var data = {}, ghVisits = [], liveMap = null, markers = {};
  var path = location.pathname.replace(/index\.html$/, "");
  var isShell = /\/visits\/view\/$/.test(path), isVisits = /\/visits\/$/.test(path), isHome = /\/home\/$/.test(path);

  /* ---------- photos -> lightbox ---------- */
  function metaItem(m) {
    return { src: FA.root + m.img, label: m.label, officer: m.officer, shop: m.shop, takenAt: m.takenAt, lat: m.lat, lng: m.lng, acc: m.acc, ref: m.ref };
  }
  function makeZoomable() {
    $$("img[data-photo-id], img[data-gh-idx]").forEach(function (im) { im.tabIndex = 0; im.setAttribute("role", "button"); });
  }
  function openFrom(im) { FA.data.then(function (d) { data = d || data; openNow(im); }); }
  function openNow(im) {
    if (im.hasAttribute("data-gh-idx")) { FA.openPhotos(window.__ghItems, +im.getAttribute("data-gh-idx")); return; }
    var m = data.photos && data.photos[im.getAttribute("data-photo-id")];
    if (!m) return;
    var group = $$("img[data-photo-id]").filter(function (x) { var o = data.photos[x.getAttribute("data-photo-id")]; return o && (m.visitId ? o.visitId === m.visitId : o.kind === m.kind); });
    FA.openPhotos(group.map(function (x) { return metaItem(data.photos[x.getAttribute("data-photo-id")]); }), group.indexOf(im));
  }
  document.addEventListener("click", function (e) {
    var im = e.target.closest("img[data-photo-id], img[data-gh-idx]");
    if (im) { e.preventDefault(); openFrom(im); }
  });
  document.addEventListener("keydown", function (e) {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches("img[data-photo-id], img[data-gh-idx]")) { e.preventDefault(); openFrom(e.target); }
  });

  /* ---------- overview: live map ---------- */
  function initLiveMap() {
    var host = $('[data-demo-map="live"]');
    if (!host || !window.L || !data.officers) return;
    var L = window.L, pts = [];
    liveMap = L.map(host, { scrollWheelZoom: true, fadeAnimation: false }).setView([13.0827, 80.2707], 11);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(liveMap);
    data.officers.forEach(function (o) {
      if (o.lat == null) return;
      var ini = o.name.split(" ").map(function (w) { return w[0]; }).join("").slice(0, 2);
      var off = (o.badges || []).indexOf("Location off") >= 0;
      var bg = off ? "#d97706" : /Working/.test(o.badges[0]) ? "#059669" : /Finished/.test(o.badges[0]) ? "#6b7280" : "#2563eb";
      var icon = L.divIcon({ className: "", html: '<div style="width:34px;height:34px;border-radius:50%;background:' + bg + ';color:#fff;font:700 13px/30px system-ui;text-align:center;border:2px solid #fff;box-shadow:0 1px 6px #0006">' + ini + "</div>", iconSize: [34, 34], iconAnchor: [17, 17] });
      var mk = L.marker([o.lat, o.lng], { icon: icon, title: o.name }).addTo(liveMap);
      mk.bindPopup(popup(o));
      markers[o.name] = { marker: mk, o: o };
      pts.push([o.lat, o.lng]);
    });
    if (pts.length) liveMap.fitBounds(pts, { padding: [40, 40], maxZoom: 14 });
    $$('section[aria-labelledby="team-h"] li button').forEach(function (b) {
      var st = $("strong", b), name = st ? st.textContent.trim() : "";
      b.setAttribute("data-officer", name);
      b.addEventListener("click", function (e) {
        e.preventDefault();
        var m = markers[b.getAttribute("data-officer")];
        if (!m) { FA.toast(name + " has no location today"); return; }
        liveMap.closePopup();
        liveMap.setView(m.marker.getLatLng(), 15, { animate: false }); m.marker.openPopup();
      });
    });
  }
  function popup(o) {
    return "<strong>" + FA.esc(o.name) + "</strong><br>" + FA.esc((o.badges || []).join(" · ")) + "<br>" + FA.esc(o.lastSeen || "");
  }

  /* ---------- visits that arrived through GitHub ---------- */
  function todayIst() { return FA.istDate(new Date().toISOString()); }
  function outcomeText(v) { return v.outcome === "order" ? "Order" : "Not converted"; }
  function phoneMask(p) { var d = String(p || "").replace(/\D/g, ""); return d.length >= 4 ? "+91 •••••• " + d.slice(-4) : "—"; }

  function bumpCounters() {
    var td = ghVisits.filter(function (v) { return FA.istDate(v.at) === todayIst(); });
    var add = { "Visits today": td.length, "Orders today": td.filter(function (v) { return v.outcome === "order"; }).length, "Value today": td.reduce(function (s, v) { return s + (v.outcome === "order" ? Number(v.value) || 0 : 0); }, 0) };
    $$("dl[aria-label=Today] dt").forEach(function (dt) {
      var k = dt.textContent.trim();
      if (!(k in add)) return;
      var dd = dt.parentElement.querySelector("dd");
      if (dd.dataset.base == null) dd.dataset.base = String(Number(dd.textContent.replace(/[^\d]/g, "")) || 0);
      var n = Number(dd.dataset.base) + add[k];
      dd.textContent = k === "Value today" ? FA.inr(n) : String(n);
    });
  }

  function updateOfficerMarker() {
    if (!liveMap) return;
    ghVisits.forEach(function (v) {
      var m = markers[v.officer && v.officer.name];
      if (!m || !(v.lat != null)) return;
      if (m.at && m.at >= v.at) return;
      m.at = v.at;
      m.marker.setLatLng([v.lat, v.lng]);
      m.o.lastSeen = "Last seen " + FA.istHM(v.at) + " IST";
      m.marker.setPopupContent(popup(m.o) + "<br>Visit: " + FA.esc(v.shop));
    });
    $$('section[aria-labelledby="team-h"] li button').forEach(function (b) {
      var m = markers[b.getAttribute("data-officer")];
      if (m && m.at) { var st = b.querySelector("strong"); if (st && st.nextElementSibling) st.nextElementSibling.textContent = m.o.lastSeen; }
    });
  }

  var seededRows = null, seedDate = null;
  function renderVisitsList() {
    var tbody = $("main table tbody");
    if (!tbody) return;
    if (!seededRows) { seededRows = $$("tr", tbody); var di = $('input[name="date"]'); seedDate = di ? di.value : null; }
    $$("tr[data-gh]", tbody).forEach(function (r) { r.remove(); });
    var tpl = seededRows[0];
    ghVisits.slice().sort(function (a, b) { return a.at < b.at ? 1 : -1; }).reverse().forEach(function (v) {
      var tr = tpl.cloneNode(true); tr.setAttribute("data-gh", v.id); tr.setAttribute("data-date", FA.istDate(v.at));
      function cell(l, t) { var c = $('td[data-label="' + l + '"]', tr); if (c) c.textContent = t; }
      cell("Time", FA.istHM(v.at)); cell("Shopkeeper", v.shopkeeper); cell("Phone", phoneMask(v.phone)); cell("Officer", v.officer.name); cell("Area", v.area || "—");
      cell("Outcome", outcomeText(v)); cell("Value", v.outcome === "order" && v.value ? FA.inr(v.value) : "—");
      var a = $('td[data-label="Shop"] a', tr);
      a.textContent = v.shop; a.setAttribute("href", "view/index.html?id=" + encodeURIComponent(v.id)); a.removeAttribute("aria-disabled"); a.removeAttribute("data-visit-id");
      var badge = document.createElement("span"); badge.className = "fa-new-badge"; badge.textContent = "New"; a.insertAdjacentElement("afterend", badge);
      tbody.insertBefore(tr, tbody.firstChild);
    });
    applyFilters();
  }
  function applyFilters() {
    var tbody = $("main table tbody");
    if (!tbody || !seededRows) return;
    var f = $("main form"), date = f && $('input[name="date"]', f) ? $('input[name="date"]', f).value : "";
    var off = f && $('select[name="officer"]', f), out = f && $('select[name="outcome"]', f);
    var officer = off && off.value ? off.options[off.selectedIndex].text : "", outcome = out ? out.value : "", shown = 0;
    $$("tr", tbody).forEach(function (tr) {
      if (tr.hasAttribute("data-empty")) return;
      var gh = tr.hasAttribute("data-gh"), ok = true;
      var cells = function (l) { var c = $('td[data-label="' + l + '"]', tr); return c ? c.textContent.trim() : ""; };
      if (officer && cells("Officer") !== officer) ok = false;
      if (outcome === "order" && cells("Outcome") !== "Order") ok = false;
      if (outcome === "not_converted" && cells("Outcome") !== "Not converted") ok = false;
      if (date) ok = ok && (gh ? tr.getAttribute("data-date") === date || (date === seedDate && tr.getAttribute("data-date") === todayIst()) : date === seedDate);
      tr.style.display = ok ? "" : "none";
      if (ok) shown++;
    });
    var empty = $("tr[data-empty]", tbody);
    if (!shown && !empty) {
      var cols = $$("thead th", tbody.parentElement).length || 8;
      var er = document.createElement("tr"); er.setAttribute("data-empty", "");
      er.innerHTML = '<td colspan="' + cols + '" style="padding:18px;text-align:center;color:#6b7280">No visits match these filters.</td>';
      tbody.appendChild(er);
    } else if (shown && empty) empty.remove();
  }
  function initFilters() {
    var f = $("main form");
    if (!f || !isVisits) return;
    f.addEventListener("submit", function (e) { e.preventDefault(); applyFilters(); });
    f.addEventListener("change", applyFilters);
    $$("button", f).forEach(function (b) { b.addEventListener("click", function (e) { e.preventDefault(); applyFilters(); }); });
  }

  /* ---------- generated detail page for GitHub visits ---------- */
  function renderShell(done) {
    var main = $("main");
    var id = new URLSearchParams(location.search).get("id");
    var v = ghVisits.filter(function (x) { return x.id === id; })[0];
    if (!v) { main.style.visibility = "visible"; $("h1", main).textContent = done ? "Visit not found" : "Loading visit…"; return; }
    main.style.visibility = "visible";
    $("h1", main).textContent = v.shop;
    var vals = { Time: FA.istHMS(v.at), Officer: v.officer.name, Shopkeeper: v.shopkeeper, Phone: v.phone ? "+91 " + v.phone : "—", Area: v.area || "—", Outcome: outcomeText(v), Value: v.outcome === "order" && v.value ? FA.inr(v.value) : "—", Notes: v.notes || v.reason || "—", GPS: Number(v.lat).toFixed(5) + ", " + Number(v.lng).toFixed(5) };
    $$("dl > div", main).forEach(function (row) { var k = $("dt", row).textContent.trim(); if (k in vals) $("dd", row).textContent = vals[k]; });
    var figs = $$("section[aria-labelledby=photos-h] figure", main);
    if (!figs.length) return;
    var tpl = figs[0], parent = tpl.parentElement, items = [];
    if (!(v.photos || []).length) {
      figs.forEach(function (f) { parent.removeChild(f); });
      if (!$("[data-no-photos]", main)) { var np = document.createElement("p"); np.setAttribute("data-no-photos", ""); np.textContent = "No photos"; parent.appendChild(np); }
      window.__ghItems = [];
      return;
    }
    figs.forEach(function (f, i) { if (i) parent.removeChild(f); });
    (v.photos || []).forEach(function (ph, i) {
      var fg = i === 0 ? tpl : tpl.cloneNode(true);
      $("figcaption", fg).textContent = ph.label || ph.kind;
      var im = $("img", fg); im.removeAttribute("data-photo-id"); im.setAttribute("data-gh-idx", String(i)); im.src = FA.photoUrl(v, ph); im.alt = (ph.label || ph.kind) + " photo";
      var ps = $$("p", fg); ps.forEach(function (p, k) { if (k) p.remove(); });
      if (ps[0]) ps[0].textContent = Number(ph.lat).toFixed(5) + ", " + Number(ph.lng).toFixed(5) + " ±" + Math.round(ph.acc) + " m · taken " + FA.istHMS(ph.takenAt) + (ph.approximate ? " (approximate)" : "");
      if (i) parent.appendChild(fg);
      items.push({ src: FA.photoUrl(v, ph), label: ph.label || ph.kind, officer: v.officer.name, shop: v.shop, takenAt: ph.takenAt, lat: ph.lat, lng: ph.lng, acc: ph.acc, approx: ph.approximate, ref: { lat: v.lat, lng: v.lng, label: "Visit location" } });
    });
    window.__ghItems = items;
    makeZoomable();
  }

  /* ---------- buttons that would change data ---------- */
  document.addEventListener("click", function (e) {
    if (e.defaultPrevented) return;
    var b = e.target.closest("button");
    if (!b || b.disabled || b.closest("[data-demo-banner], .fa-lb, .fa-modal") || b.type === "submit") return;
    e.preventDefault();
    var t = (b.textContent || b.getAttribute("aria-label") || "").trim();
    FA.toast(/^(show|apply)/i.test(t) ? "Showing sample data for the selected filters" : "Done. Changes stay on this device (sample data).");
  });

  /* ---------- go ---------- */
  var hideShell = isShell && $("main");
  if (hideShell) $("main").style.visibility = "hidden";
  FA.data.then(function (d) {
    data = d || {};
    makeZoomable();
    if (isHome) initLiveMap();
    if (isVisits) initFilters();
    FA.syncStart(function (visits, fresh, done) {
      ghVisits = visits;
      if (isVisits) renderVisitsList();
      if (isHome) { bumpCounters(); updateOfficerMarker(); }
      if (isShell) renderShell(done);
      if (fresh.length) {
        var latest = fresh.slice().sort(function (a, b) { return a.at < b.at ? -1 : 1; })[fresh.length - 1];
        FA.toast(fresh.length === 1 ? "New visit from " + latest.officer.name + ": " + latest.shop : fresh.length + " new visits, latest from " + latest.officer.name + ": " + latest.shop, 4500);
      }
    });
  });
})();
