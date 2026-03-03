// public/app.js  ライブマップ フロントエンド

const VENUE_RADIUS = 300; // 会場ジオフェンス半径(m)
const FETCH_RADIUS = 50;  // Ticketmaster検索半径(km)

// ── モックデータ（API未設定 / フォールバック用）────────────────
const MOCK_EVENTS = [
  { id:'m1', name:'Taylor Swift - The Eras Tour Japan',    venue:'東京ドーム',        lat:35.7057, lng:139.7517, date:'2025-08-15T20:00:00', artist:'Taylor Swift',  ticketUrl:'https://www.ticketmaster.com' },
  { id:'m2', name:'Billie Eilish - Hit Me Hard and Soft',  venue:'国立代々木競技場',  lat:35.6716, lng:139.6985, date:'2025-09-20T19:30:00', artist:'Billie Eilish', ticketUrl:'https://www.ticketmaster.com' },
  { id:'m3', name:'Bruno Mars Live in Tokyo',              venue:'横浜アリーナ',      lat:35.5095, lng:139.6132, date:'2025-10-04T21:00:00', artist:'Bruno Mars',    ticketUrl:'https://www.ticketmaster.com' },
];

// ── ヘルパー ─────────────────────────────────────────────────
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2
    + Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

function fmtDist(m) {
  return m < 1000 ? `${m.toFixed(0)}m` : `${(m/1000).toFixed(1)}km`;
}

function fmtDate(iso) {
  if (!iso) return '日時未定';
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleString('ja-JP', {
    month:'numeric', day:'numeric', weekday:'short',
    hour:'2-digit', minute:'2-digit',
  });
}

function pinHTML(highlight = false) {
  const fill = highlight ? '#ffe566' : '#e63946';
  return `<div style="width:32px;height:40px;filter:drop-shadow(0 2px 4px rgba(0,0,0,.5));">
    <svg width="32" height="40" viewBox="0 0 32 40" xmlns="http://www.w3.org/2000/svg">
      <circle cx="16" cy="15" r="14" fill="${fill}" stroke="#fff" stroke-width="2"/>
      <path d="M16 40 L5 25 Q16 31 27 25 Z" fill="${fill}"/>
      <circle cx="16" cy="15" r="5" fill="#fff"/>
    </svg>
  </div>`;
}

// ── YouTube IFrame API ローダー ───────────────────────────────
let _ytReady = false, _ytLoading = false, _ytCbs = [];
function loadYTApi() {
  return new Promise(resolve => {
    if (_ytReady) { resolve(); return; }
    _ytCbs.push(resolve);
    if (!_ytLoading) {
      _ytLoading = true;
      window.onYouTubeIframeAPIReady = () => {
        _ytReady = true; _ytCbs.forEach(cb => cb()); _ytCbs = [];
      };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(s);
    }
  });
}

// ── アプリ本体 ────────────────────────────────────────────────
class LiveMapApp {
  constructor() {
    this.map          = null;
    this.userMarker   = null;
    this.venueMarkers = new Map(); // id → { marker, event }
    this.events       = [];
    this.nearbyId     = null;
    this.ytPlayer     = null;
    this._ytVideoId   = null;
    this.currentLat   = null;
    this.currentLng   = null;
  }

  async init() {
    this._showLoading(true, 'Leaflet を読み込み中...');
    await this._waitForLeaflet();
    this._initMap();
    this._showLoading(true, '現在地を取得中...');
    await this._waitForGPS();
  }

  // ── Leaflet ─────────────────────────────────────────────────

  _waitForLeaflet() {
    return new Promise(resolve => {
      const check = () => window.L ? resolve() : setTimeout(check, 100);
      check();
    });
  }

  _initMap() {
    const L = window.L;
    // 初期表示は東京中心（GPS取得前）
    this.map = L.map('map').setView([35.6762, 139.6503], 12);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://openstreetmap.org">OpenStreetMap</a>',
      maxZoom: 19,
    }).addTo(this.map);
  }

  // ── GPS ──────────────────────────────────────────────────────

  _waitForGPS() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) { reject(new Error('Geolocation not supported')); return; }
      navigator.geolocation.getCurrentPosition(
        async pos => {
          await this._startWithPosition(pos);
          resolve();
          // 継続監視
          navigator.geolocation.watchPosition(
            p => this._onPosition(p),
            e => console.warn('[GPS]', e.message),
            { enableHighAccuracy: true, maximumAge: 3000 }
          );
        },
        err => {
          console.warn('[GPS] 取得失敗 → モックデータで起動:', err.message);
          this._startWithMock();
          resolve();
        },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    });
  }

  async _startWithPosition(pos) {
    const { latitude: lat, longitude: lng } = pos.coords;
    this.currentLat = lat; this.currentLng = lng;
    this.map.setView([lat, lng], 14);
    this._updateUserMarker(lat, lng);
    this._showLoading(true, 'ライブイベントを検索中...');
    await this._fetchAndPlot(lat, lng);
    this._showLoading(false);
  }

  _startWithMock() {
    this.events = MOCK_EVENTS;
    this._plotVenues();
    this._showLoading(false);
  }

  _onPosition(pos) {
    const { latitude: lat, longitude: lng } = pos.coords;
    this.currentLat = lat; this.currentLng = lng;
    this._updateUserMarker(lat, lng);
    this._checkProximity(lat, lng);
  }

  _updateUserMarker(lat, lng) {
    const L = window.L;
    const icon = L.divIcon({
      className: '',
      html: '<div class="user-dot"></div>',
      iconSize: [18,18], iconAnchor: [9,9],
    });
    if (this.userMarker) {
      this.userMarker.setLatLng([lat, lng]);
    } else {
      this.userMarker = L.marker([lat, lng], { icon, zIndexOffset: 1000 }).addTo(this.map);
    }
  }

  // ── イベント取得 ─────────────────────────────────────────────

  async _fetchAndPlot(lat, lng) {
    try {
      const health = await fetch('/api/health').then(r => r.json()).catch(() => ({}));
      if (!health.ticketmaster) {
        console.warn('Ticketmaster未設定 → モックデータ');
        this.events = MOCK_EVENTS;
      } else {
        const res = await Promise.race([
          fetch(`/api/events?lat=${lat}&lng=${lng}&radius=${FETCH_RADIUS}`),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
        ]);
        const data = await res.json();
        this.events = Array.isArray(data) && data.length > 0 ? data : MOCK_EVENTS;
      }
    } catch (e) {
      console.warn('イベント取得失敗 → モックデータ:', e.message);
      this.events = MOCK_EVENTS;
    }
    this._plotVenues();
  }

  // ── ベニュープロット ─────────────────────────────────────────

  _plotVenues() {
    const L = window.L;
    this.venueMarkers.clear();
    for (const ev of this.events) {
      const icon = L.divIcon({
        className: '', html: pinHTML(false),
        iconSize: [32,40], iconAnchor: [16,40], popupAnchor: [0,-42],
      });
      const marker = L.marker([ev.lat, ev.lng], { icon }).addTo(this.map);
      marker.bindPopup(this._popupHTML(ev), { maxWidth: 240 });
      marker.bindTooltip('-- m', {
        permanent: true, direction: 'top', offset: [0,-42], className: 'lm-dist-tooltip',
      });
      marker.on('click', () => this._showInfo(ev, this._distTo(ev)));
      this.venueMarkers.set(ev.id, { marker, event: ev });
    }
    // 全会場が見えるようにフィット（GPS未取得時）
    if (!this.userMarker && this.events.length > 0) {
      const latlngs = this.events.map(e => [e.lat, e.lng]);
      this.map.fitBounds(L.latLngBounds(latlngs).pad(0.2));
    }
  }

  _distTo(ev) {
    if (this.currentLat === null) return null;
    return haversine(this.currentLat, this.currentLng, ev.lat, ev.lng);
  }

  // ── 接近検出 ─────────────────────────────────────────────────

  _checkProximity(lat, lng) {
    const L = window.L;
    let nearestId = null, nearestDist = Infinity;

    for (const [id, { marker, event }] of this.venueMarkers) {
      const dist = haversine(lat, lng, event.lat, event.lng);
      if (dist < nearestDist) { nearestDist = dist; nearestId = id; }

      // ツールチップ更新
      marker.setTooltipContent(fmtDist(dist));

      // ピンのハイライト切替
      const near = dist <= VENUE_RADIUS;
      marker.setIcon(L.divIcon({
        className: '', html: pinHTML(near),
        iconSize: [32,40], iconAnchor: [16,40], popupAnchor: [0,-42],
      }));
    }

    if (nearestId && nearestDist <= VENUE_RADIUS) {
      const { event } = this.venueMarkers.get(nearestId);
      if (this.nearbyId !== nearestId) {
        this.nearbyId = nearestId;
        this._showInfo(event, nearestDist);
        this._playYT(event.artist);
      } else {
        this._updateDist(nearestDist);
      }
    } else if (this.nearbyId !== null) {
      this.nearbyId = null;
      this._hideInfo();
      this._stopYT();
    }
  }

  // ── 情報パネル ────────────────────────────────────────────────

  _showInfo(ev, dist) {
    const distStr = dist !== null
      ? ` — <span style="color:#66ccff">${fmtDist(dist)}</span> 先` : '';
    document.getElementById('info-panel').innerHTML = `
      <div class="row">
        <div style="flex:1;min-width:0;">
          <div class="badge">🎵 LIVE EVENT${dist !== null && dist <= VENUE_RADIUS ? ' — 接近中！' : ''}</div>
          <div class="artist">${ev.artist}</div>
          <div class="venue">📍 ${ev.venue}</div>
          <div class="date" id="dist-label">🗓 ${fmtDate(ev.date)}${distStr}</div>
        </div>
        <a href="${ev.ticketUrl}" target="_blank" class="ticket-btn">チケット<br>購入</a>
      </div>
      ${ev.name !== ev.artist ? `<div class="event-name">${ev.name}</div>` : ''}
    `;
    const panel = document.getElementById('info-panel');
    panel.classList.add('visible');
    requestAnimationFrame(() => {
      const yt = document.getElementById('yt-container');
      if (yt) yt.style.bottom = panel.offsetHeight + 4 + 'px';
    });
  }

  _updateDist(dist) {
    const el = document.getElementById('dist-label');
    if (!el || this.nearbyId === null) return;
    const ev = this.venueMarkers.get(this.nearbyId)?.event;
    if (ev) el.innerHTML = `🗓 ${fmtDate(ev.date)} — <span style="color:#66ccff">${fmtDist(dist)}</span> 先`;
  }

  _hideInfo() {
    document.getElementById('info-panel')?.classList.remove('visible');
  }

  _popupHTML(ev) {
    return `<div style="font-family:monospace;min-width:170px;line-height:1.6;">
      <b>${ev.artist}</b><br>
      <span style="font-size:12px;color:#555">📍 ${ev.venue}</span><br>
      <span style="font-size:11px;color:#888">🗓 ${fmtDate(ev.date)}</span><br>
      <a href="${ev.ticketUrl}" target="_blank" style="color:#e63946;font-size:12px;font-weight:bold;">
        チケット購入 →
      </a>
    </div>`;
  }

  // ── YouTube ──────────────────────────────────────────────────

  async _playYT(artist) {
    try {
      const health = await fetch('/api/health').then(r => r.json()).catch(() => ({}));
      if (!health.youtube) return;
      const res = await Promise.race([
        fetch(`/api/youtube?artist=${encodeURIComponent(artist)}`),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000)),
      ]);
      const { videoId } = await res.json();
      if (videoId) this._loadPlayer(videoId);
    } catch (e) {
      console.warn('[YT] 取得失敗:', e.message);
    }
  }

  async _loadPlayer(videoId) {
    if (this._ytVideoId === videoId && this.ytPlayer) return;
    this._ytVideoId = videoId;
    await loadYTApi();

    const container = document.getElementById('yt-container');
    if (this.ytPlayer) { try { this.ytPlayer.destroy(); } catch(e){} this.ytPlayer = null; }
    container.innerHTML = '';
    const el = document.createElement('div');
    container.appendChild(el);

    this.ytPlayer = new window.YT.Player(el, {
      videoId,
      width: '100%', height: '100%',
      playerVars: { autoplay:1, controls:1, rel:0, playsinline:1 },
      events: { onReady: e => e.target.playVideo() },
    });
    container.classList.add('visible');
  }

  _stopYT() {
    if (this.ytPlayer) { try { this.ytPlayer.stopVideo(); } catch(e){} }
    document.getElementById('yt-container')?.classList.remove('visible');
  }

  // ── ローディング ──────────────────────────────────────────────

  _showLoading(show, msg = '') {
    const el = document.getElementById('loading');
    if (!el) return;
    if (show) {
      el.classList.remove('hidden');
      const msgEl = el.querySelector('.msg');
      if (msgEl && msg) msgEl.textContent = msg;
    } else {
      el.classList.add('hidden');
    }
  }
}

// ── 起動 ─────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  const app = new LiveMapApp();
  app.init().catch(e => console.error('[LiveMap] init error:', e));
});
