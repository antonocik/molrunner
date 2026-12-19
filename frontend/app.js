'use strict';

const STATUS_LABEL = {
  queued: 'Menunggu',
  running: 'Berjalan',
  succeeded: 'Selesai',
  failed: 'Gagal',
  canceled: 'Dibatalkan',
};

const FORCE_LABEL = {
  auto: 'Auto',
  mmff94: 'MMFF94',
  mmff94s: 'MMFF94s',
  uff: 'UFF',
};

const state = {
  jobs: [],
  counts: {},
  selectedId: null,
  detail: null,
  filter: 'all',
  tab: 'smiles',
  file: null,
  health: null,
  selectedConformer: 0,
  style: 'stick',
  showHydrogen: false,
  spinning: false,
  viewer: null,
  renderedKey: null,
  renderedJobId: null,
  pollTimer: null,
  refreshing: false,
  submitting: false,
  examples: [],
};

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function fmt(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  return new Intl.NumberFormat('id-ID', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(Number(value));
}

function fmtInt(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  return new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 }).format(Number(value));
}

function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds < 60) return `${fmt(seconds, 1)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} mnt ${Math.round(seconds % 60)} s`;
}

function durationSeconds(job) {
  if (!job || !job.started_at) return null;
  const end = job.finished_at ? Date.parse(job.finished_at) : Date.now();
  return Math.max(0, (end - Date.parse(job.started_at)) / 1000);
}

function relTime(iso) {
  if (!iso) return '—';
  const diff = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (diff < 45) return 'baru saja';
  if (diff < 3600) return `${Math.round(diff / 60)} mnt lalu`;
  if (diff < 86400) return `${Math.round(diff / 3600)} j lalu`;
  return `${Math.round(diff / 86400)} h lalu`;
}

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json')
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    const detail = payload && payload.detail !== undefined ? payload.detail : payload;
    let message = `HTTP ${response.status}`;
    if (typeof detail === 'string') message = detail;
    else if (detail && typeof detail.message === 'string') message = detail.message;
    const error = new Error(message);
    error.status = response.status;
    error.payload = detail;
    throw error;
  }
  return payload;
}

/* ---------------- Toasts ---------------- */

function toast(message, kind = 'info') {
  const node = el('div', `toast ${kind}`, message);
  $('toasts').append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .25s';
    setTimeout(() => node.remove(), 260);
  }, 4200);
}

/* ---------------- Health & examples ---------------- */

async function checkHealth() {
  try {
    const data = await api('/api/health');
    state.health = data;
    const alive = Boolean(data.worker && data.worker.alive);
    const demoMode = Boolean(data.worker && data.worker.status === 'demo');
    const chip = $('worker-chip');
    chip.classList.toggle('online', alive || demoMode);
    chip.classList.toggle('offline', !alive && !demoMode);
    chip.lastElementChild.textContent = demoMode ? 'Mode demo' : alive ? 'Worker aktif' : 'Worker offline';
    $('rdkit-chip').textContent = `RDKit ${data.rdkit_version}`;
    $('worker-banner').classList.toggle('hidden', alive || demoMode);
    updateQueueChip();
  } catch (error) {
    const chip = $('worker-chip');
    chip.classList.remove('online');
    chip.classList.add('offline');
    chip.lastElementChild.textContent = 'Server offline';
    $('worker-banner').classList.remove('hidden');
  }
}

function updateQueueChip() {
  const counts = state.counts || {};
  const active = (counts.queued || 0) + (counts.running || 0);
  const total = counts.total || 0;
  $('queue-chip').textContent = active ? `${active} aktif` : total ? `${total} job` : 'Antrean kosong';
}

async function loadExamples() {
  try {
    const data = await api('/api/examples');
    state.examples = data.examples || [];
    const wrap = $('examples');
    wrap.replaceChildren(
      ...state.examples.map((example) => {
        const button = el('button', 'example-chip', example.name);
        button.type = 'button';
        button.title = `${example.hint || ''}\n${example.smiles}`.trim();
        button.addEventListener('click', () => {
          $('smiles-input').value = example.smiles;
          $('name-input').value = example.name;
          switchTab('smiles');
          $('smiles-input').focus();
        });
        return button;
      })
    );
  } catch (error) {
    /* examples are a convenience; ignore failures */
  }
}

/* ---------------- Tabs & file input ---------------- */

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.tab').forEach((node) => {
    const on = node.dataset.tab === tab;
    node.classList.toggle('active', on);
    node.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('[data-panel]').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.panel !== tab);
  });
}

function setFile(file) {
  state.file = file || null;
  const selected = $('file-selected');
  if (!file) {
    selected.classList.add('hidden');
    $('file-input').value = '';
    return;
  }
  $('file-name').textContent = file.name;
  $('file-size').textContent = `${fmt(file.size / 1024, 1)} KB`;
  selected.classList.remove('hidden');
}

/* ---------------- Job submission ---------------- */

function readOptions() {
  const intValue = (id, fallback) => {
    const parsed = parseInt($(id).value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const floatValue = (id, fallback) => {
    const parsed = parseFloat($(id).value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    num_conformers: intValue('opt-conformers', 10),
    force_field: $('opt-forcefield').value,
    max_iters: intValue('opt-iters', 500),
    seed: intValue('opt-seed', 42),
    prune_rms: floatValue('opt-prune', 0.1),
    optimize: $('opt-optimize').checked,
    keep_largest_fragment: $('opt-largest').checked,
  };
}

async function submitJobs() {
  if (state.submitting) return;
  const options = readOptions();

  if (state.tab === 'file') {
    if (!state.file) {
      showFeedback({ error: 'Pilih berkas SDF, MOL, atau SMILES terlebih dahulu.' });
      return;
    }
  } else if (!$('smiles-input').value.trim()) {
    showFeedback({ error: 'Masukkan SMILES terlebih dahulu.' });
    return;
  }

  state.submitting = true;
  const button = $('submit-btn');
  button.classList.add('loading');
  button.disabled = true;

  try {
    let result;
    if (state.tab === 'file') {
      const body = new FormData();
      body.append('file', state.file);
      body.append('options', JSON.stringify(options));
      result = await api('/api/jobs/upload', { method: 'POST', body });
    } else {
      const name = $('name-input').value.trim();
      result = await api('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          smiles: $('smiles-input').value,
          name: name || null,
          options,
        }),
      });
    }
    handleCreated(result);
  } catch (error) {
    const payload = error.payload;
    if (payload && Array.isArray(payload.rejected) && payload.rejected.length) {
      showFeedback({
        error: payload.message || 'Validasi gagal.',
        rejected: payload.rejected,
      });
    } else {
      showFeedback({ error: error.message || 'Permintaan gagal.' });
    }
    toast(error.message || 'Permintaan gagal', 'error');
  } finally {
    state.submitting = false;
    button.classList.remove('loading');
    button.disabled = false;
  }
}

function handleCreated(result) {
  const created = result.created || [];
  const rejected = result.rejected || [];
  const warnings = created.flatMap((job) =>
    (job.warnings || []).map((warning) => `${job.name}: ${warning}`)
  );
  showFeedback({ created: created.length, rejected, warnings });
  if (created.length) {
    toast(`${created.length} job masuk antrean`, 'success');
    selectJob(created[0].id);
    refreshJobs();
  }
}

function showFeedback({ error, created, rejected = [], warnings = [] }) {
  const box = $('feedback');
  box.replaceChildren();
  let hasContent = false;

  if (error) {
    const note = el('div', 'note error');
    note.append(el('strong', null, 'Tidak dapat diproses'));
    note.append(document.createTextNode(error));
    if (rejected.length) {
      const list = el('ul');
      rejected.slice(0, 8).forEach((item) => {
        list.append(el('li', null, `${item.name || `Entri ${item.index + 1}`}: ${item.error}`));
      });
      if (rejected.length > 8) list.append(el('li', null, `… dan ${rejected.length - 8} lainnya`));
      note.append(list);
    }
    box.append(note);
    hasContent = true;
  } else if (created) {
    const note = el('div', 'note success');
    note.append(el('strong', null, `${created} molekul valid`));
    note.append(document.createTextNode('Job dikirim ke worker. Pantau progres di antrean.'));
    box.append(note);
    hasContent = true;
  }

  if (rejected.length && error === undefined) {
    const note = el('div', 'note warn');
    note.append(el('strong', null, `${rejected.length} entri ditolak`));
    const list = el('ul');
    rejected.slice(0, 8).forEach((item) => {
      list.append(el('li', null, `${item.name || `Entri ${item.index + 1}`}: ${item.error}`));
    });
    if (rejected.length > 8) list.append(el('li', null, `… dan ${rejected.length - 8} lainnya`));
    note.append(list);
    box.append(note);
    hasContent = true;
  }

  if (warnings.length) {
    const note = el('div', 'note');
    note.append(el('strong', null, 'Catatan validasi'));
    const list = el('ul');
    warnings.slice(0, 8).forEach((warning) => list.append(el('li', null, warning)));
    note.append(list);
    box.append(note);
    hasContent = true;
  }

  box.classList.toggle('hidden', !hasContent);
}

/* ---------------- Queue ---------------- */

function renderQueue() {
  const list = $('job-list');
  const jobs = state.jobs.filter((job) => {
    if (state.filter === 'active') return job.status === 'queued' || job.status === 'running';
    if (state.filter === 'done') return job.status === 'succeeded';
    if (state.filter === 'failed') return job.status === 'failed' || job.status === 'canceled';
    return true;
  });

  if (!jobs.length) {
    list.replaceChildren(el('div', 'empty-small', 'Belum ada job pada filter ini.'));
    return;
  }
  list.replaceChildren(...jobs.map(jobRow));
}

function jobMeta(job) {
  const parts = [];
  if (job.status === 'running') parts.push(job.stage || 'berjalan');
  else if (job.status === 'queued') parts.push('menunggu worker');
  else if (job.conformers !== null && job.conformers !== undefined) parts.push(`${job.conformers} konf`);
  if (job.force_field) parts.push(job.force_field);
  const seconds = durationSeconds(job);
  if (seconds !== null) parts.push(fmtDuration(seconds));
  if (job.status === 'failed') parts.push('klik untuk detail');
  return parts.join(' · ');
}

function jobRow(job) {
  const row = el('div', `job-row${job.id === state.selectedId ? ' active' : ''}`);
  row.dataset.id = job.id;
  row.setAttribute('role', 'button');
  row.tabIndex = 0;
  row.setAttribute('aria-label', `Job ${job.name}, status ${STATUS_LABEL[job.status] || job.status}`);
  row.addEventListener('click', () => selectJob(job.id));
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectJob(job.id);
    }
  });

  row.append(el('span', `job-dot ${job.status}`));

  const main = el('div', 'job-main');
  main.append(el('span', 'job-name', job.name));
  main.append(el('span', 'job-meta', jobMeta(job)));
  row.append(main);

  const side = el('div', 'job-side');
  if (job.status === 'succeeded' && job.energy_min !== null && job.energy_min !== undefined) {
    const energy = el('span', 'job-energy', fmt(job.energy_min, 3));
    energy.append(el('small', null, ' kcal'));
    side.append(energy);
  }
  const remove = el('button', 'job-del', '×');
  remove.type = 'button';
  remove.title = 'Hapus job';
  remove.setAttribute('aria-label', `Hapus job ${job.name}`);
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    removeJob(job);
  });
  side.append(remove);
  row.append(side);

  if (job.status === 'queued' || job.status === 'running') {
    const track = el('div', 'row-progress');
    const fill = el('i');
    fill.style.width = `${Math.round((job.progress || 0) * 100)}%`;
    track.append(fill);
    row.append(track);
  }
  return row;
}

function selectJob(id) {
  if (state.selectedId !== id) {
    state.selectedConformer = 0;
    state.renderedKey = null;
    state.renderedJobId = null;
    if (state.viewer) {
      state.viewer.removeAllModels();
      state.viewer.render();
    }
  }
  state.selectedId = id;
  renderQueue();
  loadDetail(id);
}

function clearSelection() {
  state.selectedId = null;
  state.detail = null;
  state.renderedKey = null;
  state.renderedJobId = null;
  if (state.viewer) {
    state.viewer.removeAllModels();
    state.viewer.render();
  }
  $('detail').classList.add('hidden');
  $('detail-empty').classList.remove('hidden');
}

async function refreshJobs() {
  if (state.refreshing) return;
  state.refreshing = true;
  clearTimeout(state.pollTimer);
  try {
    const data = await api('/api/jobs?limit=100');
    state.jobs = data.jobs || [];
    state.counts = data.counts || {};
    updateQueueChip();
    renderQueue();

    if (state.selectedId) {
      const summary = state.jobs.find((job) => job.id === state.selectedId);
      if (!summary) {
        clearSelection();
      } else if (
        !state.detail ||
        summary.updated_at !== state.detail.updated_at ||
        summary.status !== state.detail.status
      ) {
        await loadDetail(state.selectedId);
      }
    }
  } catch (error) {
    /* transient network errors are retried by the next poll */
  } finally {
    state.refreshing = false;
    const active = state.jobs.some((job) => job.status === 'queued' || job.status === 'running');
    state.pollTimer = setTimeout(refreshJobs, active ? 1000 : 5000);
  }
}

/* ---------------- Detail ---------------- */

async function loadDetail(id) {
  try {
    const job = await api(`/api/jobs/${id}`);
    if (state.selectedId !== id) return;
    const previous = state.detail;
    if (previous && previous.status !== 'succeeded' && job.status === 'succeeded') {
      state.selectedConformer = 0;
      state.renderedKey = null;
    }
    if (job.status !== 'succeeded') {
      if (state.viewer && state.renderedJobId) {
        state.viewer.removeAllModels();
        state.viewer.render();
      }
      state.renderedKey = null;
      state.renderedJobId = null;
    }
    state.detail = job;
    renderDetail();
  } catch (error) {
    toast(error.message || 'Gagal memuat detail job', 'error');
  }
}

function renderDetail() {
  const job = state.detail;
  if (!job) return;
  const result = job.result;
  $('detail-empty').classList.add('hidden');
  $('detail').classList.remove('hidden');

  $('job-name').textContent = job.name;
  const badge = $('job-status');
  badge.className = `badge status-${job.status}`;
  badge.textContent = STATUS_LABEL[job.status] || job.status;
  $('job-subtitle').textContent = `${job.input_type.toUpperCase()} · ${(result && result.properties && result.properties.canonical_smiles) || job.formula || '—'} · ${job.id.slice(0, 8)} · ${relTime(job.created_at)}`;

  const active = job.status === 'queued' || job.status === 'running';
  const progress = $('job-progress');
  progress.classList.toggle('hidden', !active);
  if (active) {
    $('progress-fill').style.width = `${Math.round((job.progress || 0) * 100)}%`;
    $('progress-stage').textContent = job.status === 'queued' ? 'Menunggu worker…' : job.stage || 'Memproses…';
    $('progress-pct').textContent = `${Math.round((job.progress || 0) * 100)}%`;
  }

  const errorBox = $('job-error');
  if (job.status === 'failed' && job.error) {
    errorBox.replaceChildren(el('strong', null, 'Job gagal'), document.createTextNode(job.error));
    errorBox.classList.remove('hidden');
  } else {
    errorBox.classList.add('hidden');
    errorBox.replaceChildren();
  }

  const succeeded = job.status === 'succeeded' && result;
  document.querySelector('.viewer-toolbar').classList.toggle('hidden', !succeeded);
  $('btn-download').classList.toggle('hidden', !succeeded);
  $('btn-retry').classList.toggle('hidden', active);
  $('btn-cancel').classList.toggle('hidden', !active);
  $('btn-delete').classList.toggle('hidden', job.status === 'running');

  const placeholder = $('viewer-placeholder');
  placeholder.classList.toggle('hidden', Boolean(succeeded));
  placeholder.querySelector('.spinner').classList.toggle('hidden', !active);
  if (!succeeded) {
    $('viewer-placeholder-text').textContent =
      job.status === 'queued'
        ? 'Menunggu worker…'
        : job.status === 'running'
          ? `${job.stage || 'Memproses'} · ${Math.round((job.progress || 0) * 100)}%`
          : job.status === 'failed'
            ? 'Job gagal — tidak ada struktur 3D.'
            : 'Job dibatalkan.';
  }

  renderIdentity(job, result);
  renderProperties(result);
  renderWarnings(result);
  renderTiming(job, result);
  renderConformerList(job, result);
  updateViewerLabel(job, result);
  if (succeeded) renderMolecule(job);
}

function copyRow(text) {
  const wrap = el('span', 'copy-row');
  const code = el('code', null, text);
  code.title = text;
  wrap.append(code);
  if (text && text !== '—') {
    const button = el('button', 'copy-btn', 'salin');
    button.type = 'button';
    button.addEventListener('click', () => copyText(text));
    wrap.append(button);
  }
  return wrap;
}

function kvRows(target, rows) {
  const nodes = [];
  rows.forEach(([key, value]) => {
    nodes.push(el('dt', null, key));
    const dd = el('dd');
    if (value instanceof Node) dd.append(value);
    else dd.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
    nodes.push(dd);
  });
  target.replaceChildren(...nodes);
}

function withUnit(value, digits, unit) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  const span = el('span');
  span.append(document.createTextNode(fmt(value, digits)));
  span.append(el('span', 'unit', unit));
  return span;
}

function renderIdentity(job, result) {
  const properties = (result && result.properties) || {};
  kvRows($('identity-list'), [
    ['Status', STATUS_LABEL[job.status] || job.status],
    ['Rumus', job.formula || properties.formula || '—'],
    ['SMILES kanonik', copyRow(properties.canonical_smiles || '—')],
    ['InChIKey', properties.inchikey || '—'],
    ['Input', job.input_type === 'smiles' ? 'SMILES' : job.input_type.toUpperCase()],
    ['Atom berat', fmtInt(job.heavy_atoms)],
    ['Dibuat', relTime(job.created_at)],
    ['Durasi', fmtDuration(durationSeconds(job))],
  ]);
}

function renderProperties(result) {
  const properties = (result && result.properties) || {};
  const stereocenters = Array.isArray(properties.stereocenters) ? properties.stereocenters.length : null;
  const rings = properties.rings;
  const ringText =
    rings === null || rings === undefined
      ? '—'
      : `${fmtInt(rings)} (${fmtInt(properties.aromatic_rings)} aromatik)`;
  kvRows($('property-list'), [
    ['Massa molekul', withUnit(properties.molecular_weight, 2, 'g/mol')],
    ['Massa eksak', withUnit(properties.exact_mass, 4, 'Da')],
    ['LogP (Crippen)', fmt(properties.logp, 2)],
    ['TPSA', withUnit(properties.tpsa, 1, 'Å²')],
    ['Donor H', fmtInt(properties.hbd)],
    ['Akseptor H', fmtInt(properties.hba)],
    ['Ikatan rotasi', fmtInt(properties.rotatable_bonds)],
    ['Cincin', ringText],
    ['Muatan formal', properties.formal_charge === undefined ? '—' : (properties.formal_charge > 0 ? `+${properties.formal_charge}` : fmtInt(properties.formal_charge))],
    ['Fraksi Csp³', fmt(properties.fraction_csp3, 2)],
    ['Stereocenter', fmtInt(stereocenters)],
    ['Total atom', fmtInt(properties.total_atoms)],
  ]);
}

function renderWarnings(result) {
  const card = $('warning-card');
  const warnings = (result && result.warnings) || [];
  if (!warnings.length) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  $('warning-list').replaceChildren(...warnings.map((warning) => el('li', null, warning)));
}

function renderTiming(job, result) {
  const timing = (result && result.timing) || {};
  const options = job.options || {};
  kvRows($('timing-list'), [
    ['Medan gaya', result ? result.force_field || 'tidak tersedia' : FORCE_LABEL[options.force_field] || '—'],
    ['Optimasi', result ? (result.optimized ? 'Ya' : 'Tidak') : options.optimize ? 'Ya' : 'Tidak'],
    ['Konformer', result ? `${result.embedded_conformers} / ${result.requested_conformers}` : `${options.num_conformers || '—'} diminta`],
    ['Seed', options.seed ?? '—'],
    ['Prune RMS', options.prune_rms !== undefined ? `${fmt(options.prune_rms, 2)} Å` : '—'],
    ['Waktu embed', timing.embed_seconds !== undefined ? `${fmt(timing.embed_seconds, 2)} s` : '—'],
    ['Waktu optimasi', timing.optimize_seconds !== undefined ? `${fmt(timing.optimize_seconds, 2)} s` : '—'],
    ['Total', timing.total_seconds !== undefined ? `${fmt(timing.total_seconds, 2)} s` : '—'],
    ['RDKit', (result && result.rdkit_version) || (state.health && state.health.rdkit_version) || '—'],
  ]);
}

function renderConformerList(job, result) {
  const list = $('conformer-list');
  const summary = $('conformer-summary');
  const conformers = (result && result.conformers) || [];

  if (!conformers.length) {
    list.replaceChildren(el('p', 'muted-small', result ? 'Tidak ada konformer.' : 'Konformer muncul setelah job selesai.'));
    summary.textContent = '—';
    return;
  }

  summary.textContent = `${conformers.length} konformer${result.force_field ? ` · ${result.force_field}` : ''}`;
  const energies = conformers.map((conf) => conf.energy).filter((value) => typeof value === 'number');
  const min = energies.length ? Math.min(...energies) : null;
  const max = energies.length ? Math.max(...energies) : null;

  const rows = conformers.map((conf, index) => {
    const button = el('button', `conformer-row${index === state.selectedConformer ? ' active' : ''}`);
    button.type = 'button';
    button.addEventListener('click', () => {
      state.selectedConformer = index;
      renderConformerList(job, result);
      updateViewerLabel(job, result);
      renderMolecule(job);
    });

    button.append(el('span', 'conf-index', `#${index + 1}`));

    const energy = el('span', `conf-energy${index === 0 ? ' best' : ''}`, conf.energy === null || conf.energy === undefined ? '—' : fmt(conf.energy, 3));
    button.append(energy);

    const track = el('span', 'conf-bar');
    const fill = el('i');
    let width = 100;
    if (typeof conf.energy === 'number' && min !== null && max !== null && max > min) {
      width = 100 - 78 * ((conf.energy - min) / (max - min));
    }
    fill.style.width = `${Math.max(6, width)}%`;
    track.append(fill);
    button.append(track);

    let relative = '—';
    if (conf.relative_energy !== null && conf.relative_energy !== undefined) {
      relative = conf.relative_energy < 0.0005 ? '0' : `+${fmt(conf.relative_energy, 2)}`;
    }
    const rel = el('span', `conf-rel${conf.converged === false ? ' conf-warn' : ''}`, relative);
    if (conf.converged === false) rel.title = 'Tidak konvergen';
    button.append(rel);

    if (conf.converged === false) button.title = 'Optimasi tidak konvergen';
    return button;
  });

  list.replaceChildren(...rows);
}

function updateViewerLabel(job, result) {
  if (!result || !result.conformers || !result.conformers.length) {
    $('viewer-label').textContent = '—';
    $('viewer-atoms').textContent = '';
    return;
  }
  const conf = result.conformers[state.selectedConformer] || result.conformers[0];
  const energy =
    conf.energy === null || conf.energy === undefined
      ? 'energi tidak tersedia'
      : `${fmt(conf.energy, 3)} kcal/mol`;
  const relative =
    conf.relative_energy !== null && conf.relative_energy !== undefined && conf.relative_energy >= 0.0005
      ? ` (+${fmt(conf.relative_energy, 2)})`
      : '';
  $('viewer-label').textContent = `Konformer ${state.selectedConformer + 1}/${result.conformers.length} · ${result.force_field || 'tanpa medan gaya'} · ${energy}${relative}`;
  const properties = result.properties || {};
  $('viewer-atoms').textContent = `${fmtInt(properties.heavy_atoms)} atom berat · ${fmtInt(properties.total_atoms)} total`;
}

/* ---------------- 3D viewer ---------------- */

function ensureViewer() {
  if (state.viewer) return state.viewer;
  if (!window.$3Dmol) {
    toast('Pustaka 3Dmol tidak termuat. Periksa koneksi atau berkas vendor.', 'error');
    return null;
  }
  state.viewer = window.$3Dmol.createViewer($('viewer'), {
    backgroundColor: 'rgba(0,0,0,0)',
    antialias: true,
  });
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => {
      if (!state.viewer) return;
      state.viewer.resize();
      state.viewer.render();
    });
    observer.observe($('viewer'));
  }
  return state.viewer;
}

function viewerStyle() {
  const scheme = 'Jmol';
  if (state.style === 'ballstick') {
    return {
      stick: { radius: 0.08, colorscheme: scheme },
      sphere: { scale: 0.24, colorscheme: scheme },
    };
  }
  if (state.style === 'spacefill') {
    return { sphere: { scale: 1.0, colorscheme: scheme } };
  }
  if (state.style === 'line') {
    return { line: { linewidth: 1.6, colorscheme: scheme } };
  }
  return { stick: { radius: 0.13, colorscheme: scheme } };
}

function applyViewerStyle() {
  const viewer = state.viewer;
  if (!viewer) return;
  viewer.setStyle({}, viewerStyle());
  if (!state.showHydrogen) viewer.setStyle({ elem: 'H' }, {});
  viewer.render();
}

function renderMolecule(job) {
  const result = job.result;
  if (!result || !result.conformers || !result.conformers.length) return;
  const conf = result.conformers[state.selectedConformer] || result.conformers[0];
  if (!conf || !conf.mol_block) return;

  const key = `${job.id}:${state.selectedConformer}`;
  if (state.renderedKey === key) return;
  const viewer = ensureViewer();
  if (!viewer) return;

  const sameJob = state.renderedJobId === job.id;
  viewer.removeAllModels();
  viewer.addModel(conf.mol_block, 'sdf');
  applyViewerStyle();
  if (!sameJob) {
    viewer.zoomTo();
    viewer.zoom(1.1);
  }
  viewer.render();
  state.renderedKey = key;
  state.renderedJobId = job.id;
}

function resetCamera() {
  if (!state.viewer) return;
  state.viewer.zoomTo();
  state.viewer.zoom(1.1);
  state.viewer.render();
}

function toggleSpin() {
  state.spinning = !state.spinning;
  $('tool-spin').classList.toggle('active', state.spinning);
  $('tool-spin').setAttribute('aria-pressed', String(state.spinning));
  if (state.spinning) animateSpin();
}

function animateSpin() {
  if (!state.spinning) return;
  if (state.viewer) {
    state.viewer.rotate(0.65, 'y');
    state.viewer.render();
  }
  requestAnimationFrame(animateSpin);
}

/* ---------------- Job actions ---------------- */

async function removeJob(job) {
  if (!window.confirm(`Hapus job "${job.name}"?`)) return;
  try {
    await api(`/api/jobs/${job.id}`, { method: 'DELETE' });
    if (state.selectedId === job.id) clearSelection();
    toast('Job dihapus');
    refreshJobs();
  } catch (error) {
    toast(error.message || 'Gagal menghapus job', 'error');
  }
}

async function cancelSelected() {
  const job = state.detail;
  if (!job) return;
  try {
    await api(`/api/jobs/${job.id}/cancel`, { method: 'POST' });
    toast('Permintaan pembatalan dikirim');
    await loadDetail(job.id);
    refreshJobs();
  } catch (error) {
    toast(error.message || 'Gagal membatalkan job', 'error');
  }
}

async function retrySelected() {
  const job = state.detail;
  if (!job) return;
  try {
    await api(`/api/jobs/${job.id}/retry`, { method: 'POST' });
    state.selectedConformer = 0;
    state.renderedKey = null;
    toast('Job dikirim ulang ke antrean', 'success');
    await loadDetail(job.id);
    refreshJobs();
  } catch (error) {
    toast(error.message || 'Gagal mengulang job', 'error');
  }
}

async function downloadSelected() {
  const job = state.detail;
  if (!job) return;
  try {
    const response = await fetch(`/api/jobs/${job.id}/sdf`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${job.name.replace(/[^A-Za-z0-9._-]+/g, '-')}.sdf`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (error) {
    toast('Gagal mengunduh SDF', 'error');
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Disalin ke clipboard', 'success');
  } catch (error) {
    toast('Gagal menyalin ke clipboard', 'error');
  }
}

/* ---------------- Events ---------------- */

function bindEvents() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  $('submit-btn').addEventListener('click', submitJobs);

  $('smiles-input').addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      submitJobs();
    }
  });

  const dropzone = $('dropzone');
  const fileInput = $('file-input');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', () => setFile(fileInput.files && fileInput.files[0]));
  ['dragenter', 'dragover'].forEach((name) => {
    dropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dropzone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((name) => {
    dropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dropzone.classList.remove('dragover');
    });
  });
  dropzone.addEventListener('drop', (event) => {
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) setFile(file);
  });
  $('file-clear').addEventListener('click', () => setFile(null));

  document.querySelectorAll('#queue-filters .seg').forEach((button) => {
    button.addEventListener('click', () => {
      state.filter = button.dataset.filter;
      document.querySelectorAll('#queue-filters .seg').forEach((node) => {
        node.classList.toggle('active', node === button);
      });
      renderQueue();
    });
  });

  document.querySelectorAll('[data-style]').forEach((button) => {
    button.addEventListener('click', () => {
      state.style = button.dataset.style;
      document.querySelectorAll('[data-style]').forEach((node) => {
        node.classList.toggle('active', node === button);
      });
      applyViewerStyle();
    });
  });

  $('tool-hydrogen').addEventListener('click', () => {
    state.showHydrogen = !state.showHydrogen;
    $('tool-hydrogen').classList.toggle('active', state.showHydrogen);
    $('tool-hydrogen').setAttribute('aria-pressed', String(state.showHydrogen));
    applyViewerStyle();
  });
  $('tool-hydrogen').classList.toggle('active', state.showHydrogen);
  $('tool-hydrogen').setAttribute('aria-pressed', String(state.showHydrogen));

  $('tool-spin').addEventListener('click', toggleSpin);
  $('tool-reset').addEventListener('click', resetCamera);
  $('tool-fullscreen').addEventListener('click', () => {
    const card = $('viewer-card');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (card.requestFullscreen) card.requestFullscreen();
  });
  document.addEventListener('fullscreenchange', () => {
    setTimeout(() => {
      if (state.viewer) {
        state.viewer.resize();
        state.viewer.render();
      }
    }, 80);
  });

  $('btn-download').addEventListener('click', downloadSelected);
  $('btn-retry').addEventListener('click', retrySelected);
  $('btn-cancel').addEventListener('click', cancelSelected);
  $('btn-delete').addEventListener('click', () => {
    if (state.detail) removeJob(state.detail);
  });
}

/* ---------------- Boot ---------------- */

async function init() {
  bindEvents();
  await Promise.all([loadExamples(), checkHealth()]);
  refreshJobs();
  setInterval(checkHealth, 6000);
}

document.addEventListener('DOMContentLoaded', init);
