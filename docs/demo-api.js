'use strict';

/*
 * Static demo backend for GitHub Pages.
 *
 * The real application needs FastAPI, SQLite and a Python worker with RDKit.
 * GitHub Pages only serves static files, so this shim implements the same
 * /api contract in the browser. The five built-in examples use results
 * precomputed by the real RDKit pipeline. Other SMILES are looked up on
 * PubChem and only provide a single 3D structure, without MMFF energies.
 */
(() => {
  const demo = window.MOLRUNNER_DEMO;
  if (!demo) {
    console.error('Data demo MolRunner tidak ditemukan.');
    return;
  }

  const realFetch = window.fetch.bind(window);
  const jobs = new Map();
  const sources = new Map();
  const pubchemCache = new Map();
  let sequence = 0;

  const STATUSES = new Set(['queued', 'running', 'succeeded', 'failed', 'canceled']);
  const SUMMARY_KEYS = [
    'id',
    'created_at',
    'updated_at',
    'started_at',
    'finished_at',
    'status',
    'stage',
    'progress',
    'name',
    'input_type',
    'options',
    'formula',
    'heavy_atoms',
    'energy_min',
    'force_field',
    'conformers',
    'attempts',
    'cancel_requested',
    'error',
  ];
  const DEFAULT_OPTIONS = {
    num_conformers: 10,
    force_field: 'auto',
    max_iters: 500,
    seed: 42,
    prune_rms: 0.1,
    optimize: true,
    keep_largest_fragment: true,
  };

  const clone = (value) => JSON.parse(JSON.stringify(value));
  const now = () => new Date().toISOString();
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const normalizeSmiles = (value) => String(value || '').replace(/\s+/g, '').trim();

  const bySmiles = new Map();
  const byName = new Map();
  const sampleJobs = new Map();

  for (const job of demo.jobs || []) {
    if (!job || !job.result) continue;
    const canonical = job.result.properties && job.result.properties.canonical_smiles;
    if (canonical) bySmiles.set(normalizeSmiles(canonical), job);
    if (job.name) {
      byName.set(job.name.toLowerCase(), job);
      sampleJobs.set(job.name.toLowerCase(), job);
    }
  }
  for (const example of demo.examples || []) {
    const job = sampleJobs.get(example.name.toLowerCase());
    if (!job) continue;
    bySmiles.set(normalizeSmiles(example.smiles), job);
    byName.set(example.name.toLowerCase(), job);
  }

  for (const job of demo.jobs || []) {
    if (!job || !job.result) continue;
    const initial = clone(job);
    jobs.set(initial.id, initial);
    sources.set(initial.id, {
      kind: 'sample',
      source: clone(job),
      smiles: job.result.properties.canonical_smiles,
    });
  }

  function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function sdfResponse(body) {
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'chemical/x-mdl-sdfile' },
    });
  }

  function summary(job) {
    const result = {};
    for (const key of SUMMARY_KEYS) result[key] = job[key] === undefined ? null : job[key];
    result.warnings = job.warnings || [];
    return result;
  }

  function counts() {
    const result = { queued: 0, running: 0, succeeded: 0, failed: 0, canceled: 0, total: 0 };
    for (const job of jobs.values()) {
      if (Object.prototype.hasOwnProperty.call(result, job.status)) result[job.status] += 1;
      result.total += 1;
    }
    return result;
  }

  function normalizeOptions(options) {
    return { ...DEFAULT_OPTIONS, ...(options || {}) };
  }

  function makeJob({ name, inputType, options, formula, heavyAtoms, warnings }) {
    const job = {
      id: `demo-${Date.now().toString(36)}-${++sequence}`,
      created_at: now(),
      updated_at: now(),
      started_at: null,
      finished_at: null,
      status: 'queued',
      stage: 'Menunggu worker',
      progress: 0,
      name,
      input_type: inputType,
      options: normalizeOptions(options),
      formula: formula || null,
      heavy_atoms: heavyAtoms === undefined ? null : heavyAtoms,
      energy_min: null,
      force_field: null,
      conformers: null,
      attempts: 1,
      cancel_requested: 0,
      error: null,
      result: null,
      sdf: null,
      warnings: warnings || [],
    };
    jobs.set(job.id, job);
    return job;
  }

  function startJob(job, resolver) {
    setTimeout(async () => {
      if (job.status === 'canceled') return;
      job.status = 'running';
      job.started_at = now();
      job.updated_at = now();
      job.stage = 'Menyiapkan struktur';
      job.progress = 0.12;

      const ticker = setInterval(() => {
        if (job.status !== 'running') return;
        job.progress = Math.min(0.66, job.progress + 0.06);
        job.updated_at = now();
      }, 500);

      try {
        const payload = await resolver(job);
        clearInterval(ticker);
        if (job.status === 'canceled') return;

        job.stage = 'Mengoptimasi konformer';
        job.progress = 0.78;
        job.updated_at = now();
        await delay(320);
        if (job.status === 'canceled') return;

        const result = payload.result;
        job.result = result;
        job.sdf = payload.sdf || buildSdf(result);
        job.energy_min = result.energies ? result.energies.min : null;
        job.force_field = result.force_field || null;
        job.conformers = (result.conformers || []).length;
        job.formula = (result.properties && result.properties.formula) || job.formula;
        job.heavy_atoms =
          result.properties && result.properties.heavy_atoms !== undefined
            ? result.properties.heavy_atoms
            : job.heavy_atoms;
        job.status = 'succeeded';
        job.stage = 'Selesai';
        job.progress = 1;
        job.finished_at = now();
        job.updated_at = now();
      } catch (error) {
        clearInterval(ticker);
        if (job.status === 'canceled') return;
        job.status = 'failed';
        job.stage = 'Gagal';
        job.error = (error && error.message) || 'Gagal memproses molekul.';
        job.finished_at = now();
        job.updated_at = now();
      }
    }, 320);
  }

  function sampleResolver(source, options) {
    return async () => {
      const result = clone(source.result);
      const requested = Number(options.num_conformers) || result.requested_conformers;
      result.requested_conformers = requested;
      result.embedded_conformers = result.conformers.length;
      result.optimized = Boolean(options.optimize);
      result.warnings = [...(result.warnings || [])];

      if (Number(source.options.num_conformers) !== requested) {
        result.warnings.push(
          `Mode demo: hasil contoh memakai ${source.options.num_conformers} konformer, bukan ${requested}.`
        );
      }
      if (!options.optimize) {
        result.warnings.push(
          'Mode demo: konformer contoh sudah dioptimasi; opsi optimasi tidak mengubah hasil.'
        );
      }
      const requestedField = String(options.force_field || 'auto').toLowerCase();
      const resultField = String(result.force_field || '').toLowerCase();
      if (requestedField !== 'auto' && !resultField.startsWith(requestedField)) {
        result.warnings.push(
          `Mode demo: hasil contoh memakai ${result.force_field}, bukan ${requestedField.toUpperCase()}.`
        );
      }
      return { result, sdf: source.sdf || buildSdf(result) };
    };
  }

  function parseTotalAtoms(molBlock) {
    const lines = String(molBlock || '').split('\n');
    const countsLine = lines[3] || '';
    const value = parseInt(countsLine.slice(0, 3), 10);
    return Number.isFinite(value) ? value : null;
  }

  function numberOrNull(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  async function pubchemResolver(smiles) {
    if (String(smiles).length > 500) {
      throw new Error('Mode demo: SMILES terlalu panjang untuk pencarian PubChem.');
    }
    const encoded = encodeURIComponent(smiles);
    const propertyNames = [
      'MolecularFormula',
      'MolecularWeight',
      'ExactMass',
      'XLogP',
      'TPSA',
      'HBondDonorCount',
      'HBondAcceptorCount',
      'RotatableBondCount',
      'SMILES',
      'ConnectivitySMILES',
      'InChI',
      'InChIKey',
      'HeavyAtomCount',
      'Charge',
    ].join(',');
    const propertyUrl = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/smiles/${encoded}/property/${propertyNames}/JSON`;
    const sdfUrl = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/smiles/${encoded}/record/SDF?record_type=3d`;
    const started = performance.now();

    let propertyResponse;
    let sdfResponse;
    try {
      [propertyResponse, sdfResponse] = await Promise.all([realFetch(propertyUrl), realFetch(sdfUrl)]);
    } catch (error) {
      throw new Error(
        'Gagal menghubungi PubChem. Periksa koneksi internet atau gunakan contoh bawaan.'
      );
    }
    if (!propertyResponse.ok || !sdfResponse.ok) {
      throw new Error(
        'Molekul tidak ditemukan di PubChem. Mode demo statis mendukung contoh bawaan atau molekul yang tersedia di PubChem.'
      );
    }

    const propertyJson = await propertyResponse.json();
    const sdfText = await sdfResponse.text();
    const record = ((propertyJson.PropertyTable || {}).Properties || [])[0];
    if (!record) throw new Error('PubChem tidak mengembalikan properti molekul.');

    const molBlock = sdfText.split('$$$$')[0].trimEnd() + '\n';
    if (!molBlock.includes('M  END')) {
      throw new Error('PubChem tidak mengembalikan struktur 3D yang valid.');
    }

    const result = {
      force_field: 'PubChem 3D',
      optimized: false,
      requested_conformers: 1,
      embedded_conformers: 1,
      properties: {
        formula: record.MolecularFormula || '?',
        molecular_weight: numberOrNull(record.MolecularWeight),
        exact_mass: numberOrNull(record.ExactMass),
        logp: numberOrNull(record.XLogP),
        tpsa: numberOrNull(record.TPSA),
        hbd: numberOrNull(record.HBondDonorCount),
        hba: numberOrNull(record.HBondAcceptorCount),
        rotatable_bonds: numberOrNull(record.RotatableBondCount),
        rings: null,
        aromatic_rings: null,
        heavy_atoms: numberOrNull(record.HeavyAtomCount),
        total_atoms: parseTotalAtoms(molBlock),
        formal_charge: numberOrNull(record.Charge),
        fraction_csp3: null,
        radical_electrons: null,
        canonical_smiles: record.SMILES || record.ConnectivitySMILES || smiles,
        inchi: record.InChI || null,
        inchikey: record.InChIKey || null,
        stereocenters: [],
      },
      energies: null,
      conformers: [
        {
          index: 0,
          source_index: 0,
          energy: null,
          relative_energy: null,
          converged: null,
          mol_block: molBlock,
        },
      ],
      warnings: [
        'Mode demo statis: struktur 3D diambil dari PubChem; energi MMFF dan pencarian konformer tidak dijalankan di browser.',
      ],
      timing: {
        embed_seconds: 0,
        optimize_seconds: 0,
        total_seconds: Math.round((performance.now() - started) / 100) / 10,
      },
      rdkit_version: 'PubChem 3D (tanpa RDKit)',
    };
    return { result, sdf: `${molBlock}\n$$$$\n` };
  }

  function resolvePubChemCached(smiles) {
    const key = normalizeSmiles(smiles);
    if (!pubchemCache.has(key)) {
      const promise = pubchemResolver(smiles).catch((error) => {
        pubchemCache.delete(key);
        throw error;
      });
      pubchemCache.set(key, promise);
    }
    return pubchemCache.get(key);
  }

  function findSample(smiles) {
    return bySmiles.get(normalizeSmiles(smiles)) || null;
  }

  function createSampleJob(source, smiles, name, inputType, options) {
    const job = makeJob({
      name: name || source.name,
      inputType,
      options,
      formula: source.formula,
      heavyAtoms: source.heavy_atoms,
      warnings: (source.result && source.result.warnings) || [],
    });
    sources.set(job.id, {
      kind: 'sample',
      source: clone(source),
      smiles: (source.result.properties && source.result.properties.canonical_smiles) || smiles,
    });
    startJob(job, sampleResolver(source, job.options));
    return job;
  }

  function createPubChemJob(smiles, name, inputType, options, payload) {
    const properties = payload.result.properties;
    const job = makeJob({
      name: name || properties.canonical_smiles || smiles,
      inputType,
      options,
      formula: properties.formula,
      heavyAtoms: properties.heavy_atoms,
      warnings: payload.result.warnings || [],
    });
    sources.set(job.id, { kind: 'pubchem', smiles, payload });
    startJob(job, async () => payload);
    return job;
  }

  async function createJobs(entries, options, inputTypeFor) {
    const created = [];
    const rejected = [];

    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const smiles = entry[0];
      const name = entry[1];
      const forcedSource = entry[2] || null;
      const forcedError = entry[3] || null;

      if (forcedError) {
        rejected.push({ index, name: name || `Entri ${index + 1}`, error: forcedError });
        continue;
      }

      const source = forcedSource || findSample(smiles);
      if (source) {
        const job = createSampleJob(
          source,
          smiles || (source.result.properties && source.result.properties.canonical_smiles),
          name,
          inputTypeFor(source),
          options
        );
        created.push({ ...summary(job), warnings: job.warnings });
        continue;
      }

      if (!smiles) {
        rejected.push({ index, name: name || `Entri ${index + 1}`, error: 'SMILES kosong.' });
        continue;
      }

      try {
        const payload = await resolvePubChemCached(smiles);
        const job = createPubChemJob(smiles, name, inputTypeFor(null), options, payload);
        created.push({ ...summary(job), warnings: job.warnings });
      } catch (error) {
        rejected.push({
          index,
          name: name || `Entri ${index + 1}`,
          error: (error && error.message) || 'Molekul tidak dapat diproses.',
        });
      }
    }

    return { created, rejected };
  }

  function parseSmilesEntries(text) {
    const entries = [];
    for (const rawLine of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const parts = line.split(/\s+/);
      entries.push([parts[0], parts.slice(1).join(' ') || null, null, null]);
    }
    return entries;
  }

  function extractSmilesTag(record) {
    const lines = String(record || '').replace(/\r\n/g, '\n').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const match = lines[index].match(/^>\s*<([^>]+)>/);
      if (!match) continue;
      const tag = match[1].trim().toLowerCase();
      if (tag !== 'smiles' && tag !== 'canonicalsmiles' && tag !== 'isomericsmiles') continue;
      const value = (lines[index + 1] || '').trim();
      if (value) return value;
    }
    return null;
  }

  function buildSdf(result) {
    const conformers = (result && result.conformers) || [];
    const blocks = conformers.map((conf) => {
      const props = {
        CONFORMER_INDEX: conf.index,
        ENERGY_KCAL_MOL:
          conf.energy === null || conf.energy === undefined ? '' : Number(conf.energy).toFixed(6),
        RELATIVE_ENERGY_KCAL_MOL:
          conf.relative_energy === null || conf.relative_energy === undefined
            ? ''
            : Number(conf.relative_energy).toFixed(6),
        FORCE_FIELD: (result && result.force_field) || 'none',
        OPTIMIZED: String(Boolean(result && result.optimized)).toLowerCase(),
      };
      const tags = Object.entries(props)
        .map(([key, value]) => `>  <${key}>\n${value}\n\n`)
        .join('');
      return `${String(conf.mol_block || '').replace(/\n+$/, '')}\n${tags}$$$$`;
    });
    return blocks.length ? `${blocks.join('\n')}\n` : '';
  }

  async function handleCreateJobs(init) {
    let payload;
    try {
      payload = JSON.parse(init.body || '{}');
    } catch (error) {
      return jsonResponse({ detail: 'Body JSON tidak valid.' }, 422);
    }

    let entries;
    if (Array.isArray(payload.smiles)) {
      entries = payload.smiles
        .map((item) => String(item || '').trim())
        .filter(Boolean)
        .map((item) => [item, null, null, null]);
    } else {
      entries = parseSmilesEntries(payload.smiles);
    }
    if (payload.name && entries.length === 1) entries[0][1] = payload.name;

    if (!entries.length) {
      return jsonResponse(
        { detail: { message: 'Tidak ada molekul yang dikirim.', rejected: [] } },
        422
      );
    }
    if (entries.length > 50) {
      return jsonResponse(
        {
          detail: {
            message: `Maksimal 50 molekul per unggahan (diterima ${entries.length}).`,
            rejected: [],
          },
        },
        422
      );
    }

    const options = normalizeOptions(payload.options);
    const { created, rejected } = await createJobs(entries, options, () => 'smiles');
    if (!created.length) {
      return jsonResponse(
        {
          detail: {
            created: [],
            rejected,
            message: 'Tidak ada molekul valid yang dapat diproses.',
          },
        },
        422
      );
    }
    return jsonResponse({ created, rejected }, 201);
  }

  async function handleUpload(init) {
    const form = init.body;
    if (!(form instanceof FormData)) {
      return jsonResponse({ detail: 'Format unggahan tidak valid.' }, 422);
    }
    const file = form.get('file');
    if (!file) return jsonResponse({ detail: 'Tidak ada berkas yang diunggah.' }, 422);
    if (file.size > 524288) {
      return jsonResponse({ detail: 'Berkas terlalu besar (maksimal 512 KB).' }, 413);
    }

    let options = {};
    try {
      options = JSON.parse(form.get('options') || '{}');
    } catch (error) {
      options = {};
    }
    options = normalizeOptions(options);

    const text = await file.text();
    const lowerName = String(file.name || '').toLowerCase();
    const isMol = lowerName.endsWith('.mol');
    const isSdf =
      lowerName.endsWith('.sdf') ||
      (!isMol && (text.includes('$$$$') || text.includes('M  END')));

    let entries = [];
    let inputType = 'smiles';

    if (isSdf || isMol) {
      inputType = isMol ? 'mol' : 'sdf';
      const records = isSdf
        ? text
            .replace(/\r\n/g, '\n')
            .split('$$$$')
            .map((record) => record.trim())
            .filter(Boolean)
        : [text];
      for (const record of records) {
        const title = (record.split('\n')[0] || '').trim();
        const source = byName.get(title.toLowerCase()) || null;
        if (source) {
          entries.push([
            (source.result.properties && source.result.properties.canonical_smiles) || null,
            title,
            source,
            null,
          ]);
          continue;
        }
        const taggedSmiles = extractSmilesTag(record);
        if (taggedSmiles) {
          entries.push([taggedSmiles, title, null, null]);
        } else {
          entries.push([
            null,
            title || 'Molekul SDF',
            null,
            'Mode demo: unggahan SDF/MOL hanya mendukung contoh bawaan (Aspirin, Ibuprofen, Kafein, Parasetamol, Glukosa) atau record dengan tag SMILES.',
          ]);
        }
      }
    } else {
      entries = parseSmilesEntries(text);
    }

    if (!entries.length) {
      return jsonResponse(
        { detail: { message: 'Berkas tidak berisi molekul.', rejected: [] } },
        422
      );
    }
    if (entries.length > 50) {
      return jsonResponse(
        {
          detail: {
            message: `Maksimal 50 molekul per unggahan (diterima ${entries.length}).`,
            rejected: [],
          },
        },
        422
      );
    }

    const { created, rejected } = await createJobs(entries, options, () => inputType);
    if (!created.length) {
      return jsonResponse(
        {
          detail: {
            created: [],
            rejected,
            message: 'Tidak ada molekul valid yang dapat diproses.',
          },
        },
        422
      );
    }
    return jsonResponse({ created, rejected }, 201);
  }

  function getJobOr404(id) {
    const job = jobs.get(id);
    if (!job) return { error: jsonResponse({ detail: 'Job tidak ditemukan.' }, 404) };
    return { job };
  }

  async function demoFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const url = new URL(rawUrl, window.location.href);
    if (!url.pathname.startsWith('/api/')) return realFetch(input, init);

    const method = String(
      init.method || (typeof input === 'object' && input.method) || 'GET'
    ).toUpperCase();
    const parts = url.pathname.split('/').filter(Boolean);

    if (parts[1] === 'health' && method === 'GET') {
      return jsonResponse({
        status: 'ok',
        rdkit_version: '2026.09.3',
        time: now(),
        queue: counts(),
        worker: {
          alive: true,
          worker_id: 'demo-browser',
          last_seen: now(),
          status: 'demo',
          current_job: null,
        },
        limits: { max_batch: 50, max_heavy_atoms: 200, max_input_bytes: 524288 },
      });
    }

    if (parts[1] === 'examples' && method === 'GET') {
      return jsonResponse({ examples: demo.examples || [] });
    }

    if (parts[1] === 'jobs') {
      if (parts.length === 2) {
        if (method === 'GET') {
          const status = url.searchParams.get('status');
          if (status && !STATUSES.has(status)) {
            return jsonResponse({ detail: `Status tidak dikenal: ${status}` }, 422);
          }
          const limitValue = Number(url.searchParams.get('limit') || 50);
          const limit = Math.min(200, Math.max(1, Number.isFinite(limitValue) ? limitValue : 50));
          let list = [...jobs.values()].sort(
            (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)
          );
          if (status) list = list.filter((job) => job.status === status);
          return jsonResponse({
            jobs: list.slice(0, limit).map(summary),
            counts: counts(),
          });
        }
        if (method === 'POST') return handleCreateJobs(init);
      }

      if (parts[2] === 'upload' && parts.length === 3 && method === 'POST') {
        return handleUpload(init);
      }

      const id = parts[2];
      const { job, error } = getJobOr404(id);
      if (error) return error;

      if (parts.length === 3) {
        if (method === 'GET') {
          const { sdf, ...detail } = job;
          return jsonResponse(detail);
        }
        if (method === 'DELETE') {
          if (job.status === 'running') {
            return jsonResponse(
              { detail: 'Batalkan job terlebih dahulu sebelum menghapus.' },
              409
            );
          }
          job.status = 'canceled';
          jobs.delete(id);
          sources.delete(id);
          return jsonResponse({ deleted: id });
        }
      }

      if (parts[3] === 'cancel' && method === 'POST') {
        if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'canceled') {
          return jsonResponse({ detail: `Job sudah berstatus '${job.status}'.` }, 409);
        }
        job.cancel_requested = 1;
        job.updated_at = now();
        if (job.status === 'queued') {
          job.status = 'canceled';
          job.stage = 'Dibatalkan';
          job.finished_at = now();
        } else {
          job.stage = 'Membatalkan…';
          setTimeout(() => {
            if (job.status !== 'running') return;
            job.status = 'canceled';
            job.stage = 'Dibatalkan';
            job.finished_at = now();
            job.updated_at = now();
          }, 250);
        }
        return jsonResponse(summary(job));
      }

      if (parts[3] === 'retry' && method === 'POST') {
        if (job.status === 'queued' || job.status === 'running') {
          return jsonResponse(
            { detail: 'Job masih menunggu atau sedang berjalan.' },
            409
          );
        }
        const source = sources.get(id);
        if (!source) return jsonResponse({ detail: 'Sumber job demo tidak tersedia.' }, 409);

        job.status = 'queued';
        job.stage = 'Menunggu worker';
        job.progress = 0;
        job.result = null;
        job.sdf = null;
        job.energy_min = null;
        job.force_field = null;
        job.conformers = null;
        job.error = null;
        job.cancel_requested = 0;
        job.started_at = null;
        job.finished_at = null;
        job.updated_at = now();
        job.attempts += 1;

        if (source.kind === 'sample') {
          startJob(job, sampleResolver(source.source, job.options));
        } else {
          startJob(job, async () => source.payload || resolvePubChemCached(source.smiles));
        }
        return jsonResponse(summary(job));
      }

      if (parts[3] === 'sdf' && method === 'GET') {
        if (!job.result || !(job.result.conformers || []).length) {
          return jsonResponse({ detail: 'Hasil belum tersedia untuk diunduh.' }, 409);
        }
        return sdfResponse(job.sdf || buildSdf(job.result));
      }
    }

    return jsonResponse({ detail: 'Endpoint demo tidak tersedia.' }, 404);
  }

  window.fetch = demoFetch;

  function addDemoBanner() {
    const topbar = document.querySelector('.topbar');
    if (!topbar || document.querySelector('.demo-banner')) return;
    const banner = document.createElement('div');
    banner.className = 'demo-banner';
    banner.innerHTML =
      '<strong>Mode demo statis.</strong>' +
      '<span>Lima contoh dihitung dengan RDKit + MMFF94. Molekul lain memakai struktur 3D dari PubChem, tanpa optimasi MMFF.</span>' +
      '<a href="https://github.com/antonocik/molrunner" target="_blank" rel="noreferrer">Kode &amp; backend →</a>';
    topbar.insertAdjacentElement('afterend', banner);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', addDemoBanner);
  } else {
    addDemoBanner();
  }
})();
