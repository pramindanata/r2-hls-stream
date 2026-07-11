// ============================================
// Shared: detect which page we're on
// ============================================
const isPlayerPage = window.location.pathname.endsWith('player.html');

if (isPlayerPage) {
  initPlayer();
} else {
  initMainPage();
}

// ============================================
// Main Page: Upload + Video List
// ============================================
function initMainPage() {
  const form = document.getElementById('upload-form');
  const fileInput = document.getElementById('video-file');
  const dropZone = document.getElementById('drop-zone');
  const fileName = document.getElementById('file-name');
  const progressContainer = document.getElementById('progress-container');
  const progressBar = document.getElementById('progress-bar');
  const progressText = document.getElementById('progress-text');
  const uploadBtn = document.getElementById('upload-btn');
  const uploadError = document.getElementById('upload-error');
  const videoGrid = document.getElementById('video-grid');
  const emptyState = document.getElementById('empty-state');
  const listLoading = document.getElementById('list-loading');
  const listError = document.getElementById('list-error');

  // Show selected file name
  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) {
      fileName.textContent = `Selected: ${file.name} (${formatSize(file.size)})`;
    } else {
      fileName.textContent = '';
    }
  });

  // Drag and drop zone styling
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('drag-over');
  });
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const files = e.dataTransfer.files;
    if (files.length > 0) {
      fileInput.files = files;
      fileInput.dispatchEvent(new Event('change'));
    }
  });

  // Upload form submission
  form.addEventListener('submit', (e) => {
    e.preventDefault();

    const file = fileInput.files[0];
    const title = document.getElementById('title').value.trim();

    // Client-side validation
    if (!file) {
      showError(uploadError, 'Please select a video file');
      return;
    }
    if (!file.name.toLowerCase().endsWith('.mp4')) {
      showError(uploadError, 'Only MP4 files are allowed');
      return;
    }
    if (!title) {
      showError(uploadError, 'Please enter a title');
      return;
    }

    // Start upload
    uploadError.hidden = true;
    uploadBtn.disabled = true;
    progressContainer.hidden = false;
    progressBar.style.width = '0%';
    progressText.textContent = '0%';

    const formData = new FormData();
    formData.append('video', file);
    formData.append('title', title);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');

    // Progress tracking
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) {
        const pct = Math.round((event.loaded / event.total) * 100);
        progressBar.style.width = pct + '%';
        progressText.textContent = pct + '%';
      }
    });

    xhr.addEventListener('load', () => {
      uploadBtn.disabled = false;
      progressContainer.hidden = true;

      if (xhr.status >= 200 && xhr.status < 300) {
        // Success — reset form and refresh list
        form.reset();
        fileName.textContent = '';
        loadVideoList(videoGrid, emptyState, listLoading, listError);
      } else {
        let msg = 'Upload failed';
        try {
          const data = JSON.parse(xhr.responseText);
          msg = data.error || msg;
        } catch (_) { /* use default */ }
        showError(uploadError, msg);
      }
    });

    xhr.addEventListener('error', () => {
      uploadBtn.disabled = false;
      progressContainer.hidden = true;
      showError(uploadError, 'Network error — please try again');
    });

    xhr.send(formData);
  });

  // Load video list on page load
  loadVideoList(videoGrid, emptyState, listLoading, listError);
}

// ============================================
// Video List Loader
// ============================================
async function loadVideoList(videoGrid, emptyState, listLoading, listError) {
  listLoading.hidden = false;
  listError.hidden = true;
  videoGrid.innerHTML = '';

  try {
    const resp = await fetch('/api/videos');
    if (!resp.ok) throw new Error('Failed to fetch videos');

    const videos = await resp.json();
    listLoading.hidden = true;

    if (videos.length === 0) {
      videoGrid.appendChild(emptyState);
      emptyState.hidden = false;
      return;
    }

    emptyState.hidden = true;
    videos.forEach((video) => {
      const card = document.createElement('div');
      card.className = 'video-card';
      card.innerHTML = `
        <div class="card-title">${escapeHtml(video.title)}</div>
        <div class="card-meta">
          <span>${escapeHtml(video.originalFilename)}</span>
          <span>${formatDate(video.uploadDate)}</span>
        </div>
      `;
      card.addEventListener('click', () => {
        window.location.href = `player.html?id=${encodeURIComponent(video.videoId)}`;
      });
      videoGrid.appendChild(card);
    });
  } catch (err) {
    listLoading.hidden = true;
    listError.hidden = false;
    listError.textContent = 'Failed to load videos: ' + err.message;
  }
}

// ============================================
// Player Page: HLS.js Player
// ============================================
function initPlayer() {
  const videoEl = document.getElementById('video');
  const titleEl = document.getElementById('player-title');
  const loadingSpinner = document.getElementById('player-loading');
  const playerError = document.getElementById('player-error');
  const qualitySelector = document.getElementById('quality-selector');

  const params = new URLSearchParams(window.location.search);
  const videoId = params.get('id');

  if (!videoId) {
    titleEl.textContent = 'Error';
    loadingSpinner.hidden = true;
    playerError.hidden = false;
    playerError.textContent = 'No video ID provided. Go back and select a video.';
    return;
  }

  let hls = null;

  async function loadVideo() {
    try {
      const resp = await fetch(`/api/videos/${encodeURIComponent(videoId)}`);
      if (!resp.ok) {
        const data = await resp.json().catch(() => ({}));
        throw new Error(data.error || 'Video not found');
      }

      const data = await resp.json();
      titleEl.textContent = data.title || 'Untitled Video';

      const masterUrl = data.masterPlaylistUrl;

      // Check for native HLS support (Safari)
      if (Hls.isSupported()) {
        hls = new Hls();
        hls.loadSource(masterUrl);
        hls.attachMedia(videoEl);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          loadingSpinner.hidden = true;

          // Populate quality buttons
          qualitySelector.hidden = false;
          setupQualityButtons(hls, qualitySelector);

          videoEl.play().catch(() => { /* autoplay may be blocked */ });
        });

        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) {
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                loadingSpinner.hidden = true;
                playerError.hidden = false;
                playerError.textContent = 'Network error — check your connection and R2 CORS settings';
                hls.destroy();
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                console.warn('Media error, attempting recovery...');
                hls.recoverMediaError();
                break;
              default:
                loadingSpinner.hidden = true;
                playerError.hidden = false;
                playerError.textContent = 'Fatal playback error';
                hls.destroy();
                break;
            }
          }
        });
      } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
        // Native HLS (Safari)
        videoEl.src = masterUrl;
        loadingSpinner.hidden = true;
        qualitySelector.hidden = true; // Safari uses its own quality picker
        videoEl.play().catch(() => {});
      } else {
        loadingSpinner.hidden = true;
        playerError.hidden = false;
        playerError.textContent = 'Your browser does not support HLS playback. Try Chrome, Firefox, or Safari.';
      }
    } catch (err) {
      loadingSpinner.hidden = true;
      playerError.hidden = false;
      playerError.textContent = err.message;
    }
  }

  loadVideo();
}

// ============================================
// Quality Selector Setup
// ============================================
function setupQualityButtons(hls, container) {
  const buttons = container.querySelectorAll('.quality-btn');

  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const level = parseInt(btn.dataset.level, 10);
      hls.currentLevel = level;

      // Update active button
      buttons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });

  // Auto is the default
  const autoBtn = container.querySelector('[data-level="-1"]');
  if (autoBtn) autoBtn.classList.add('active');
}

// ============================================
// Utility Functions
// ============================================
function showError(el, msg) {
  el.textContent = msg;
  el.hidden = false;
}

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}
