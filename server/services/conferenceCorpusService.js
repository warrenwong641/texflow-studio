import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export const CONFERENCE_CORPUS_ROOT = path.resolve(process.cwd(), 'conference-corpus');

export const POPULAR_CONFERENCES = [
  { id: 'NeurIPS', label: 'NeurIPS', fullName: 'Advances in Neural Information Processing Systems' },
  { id: 'ICML', label: 'ICML', fullName: 'International Conference on Machine Learning' },
  { id: 'ICLR', label: 'ICLR', fullName: 'International Conference on Learning Representations' },
  { id: 'CVPR', label: 'CVPR', fullName: 'IEEE/CVF Conference on Computer Vision and Pattern Recognition' },
  { id: 'ACL', label: 'ACL', fullName: 'Annual Meeting of the Association for Computational Linguistics' },
  { id: 'EMNLP', label: 'EMNLP', fullName: 'Empirical Methods in Natural Language Processing' },
  { id: 'AAAI', label: 'AAAI', fullName: 'AAAI Conference on Artificial Intelligence' },
  { id: 'ICCV', label: 'ICCV', fullName: 'IEEE/CVF International Conference on Computer Vision' },
  { id: 'KDD', label: 'KDD', fullName: 'ACM SIGKDD Conference on Knowledge Discovery and Data Mining' },
  { id: 'IEEE INFOCOM', label: 'IEEE INFOCOM', fullName: 'IEEE Conference on Computer Communications' },
  { id: 'ACM CCS', label: 'ACM CCS', fullName: 'ACM SIGSAC Conference on Computer and Communications Security' },
  { id: 'SIGCOMM', label: 'SIGCOMM', fullName: 'ACM SIGCOMM Conference' },
];

const CONFERENCE_SEARCH_ALIASES = {
  neurips: ['Advances in Neural Information Processing Systems', 'Neural Information Processing Systems'],
  icml: ['International Conference on Machine Learning', 'ICML'],
  iclr: ['International Conference on Learning Representations', 'ICLR'],
  cvpr: ['Conference on Computer Vision and Pattern Recognition', 'CVPR'],
  acl: ['Annual Meeting of the Association for Computational Linguistics', 'ACL'],
  emnlp: ['Conference on Empirical Methods in Natural Language Processing', 'EMNLP'],
  aaai: ['AAAI Conference on Artificial Intelligence', 'AAAI'],
  iccv: ['International Conference on Computer Vision', 'ICCV'],
  kdd: ['Knowledge Discovery and Data Mining', 'KDD'],
  'ieee infocom': ['IEEE Conference on Computer Communications', 'INFOCOM'],
  infocom: ['IEEE Conference on Computer Communications', 'INFOCOM'],
  'acm ccs': ['ACM SIGSAC Conference on Computer and Communications Security', 'CCS'],
  sigcomm: ['ACM SIGCOMM', 'SIGCOMM'],
};

const activeJobs = new Map(); // slug -> { running, total, completed, currentTitle, status, promise }

export function slugifyConference(name = '') {
  return (
    String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'general'
  );
}

export function getConferenceCorpusDir(conferenceName) {
  const slug = slugifyConference(conferenceName);
  const dir = path.join(CONFERENCE_CORPUS_ROOT, slug);
  fs.mkdirSync(path.join(dir, 'pdfs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'texts'), { recursive: true });
  return dir;
}

export function getConferenceCorpusStatus(conferenceName) {
  const slug = slugifyConference(conferenceName);
  const job = activeJobs.get(slug);
  const dir = path.join(CONFERENCE_CORPUS_ROOT, slug);
  const metaPath = path.join(dir, 'corpus.json');
  let meta = null;
  try {
    if (fs.existsSync(metaPath)) {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    }
  } catch {
    meta = null;
  }

  return {
    conference: conferenceName || '',
    slug,
    running: Boolean(job?.running),
    progress: job
      ? {
          completed: job.completed,
          total: job.total,
          currentTitle: job.currentTitle,
          stage: job.stage,
        }
      : null,
    ready: Boolean(meta?.papers?.length > 0),
    paperCount: meta?.papers?.length || 0,
    pdfConvertedCount: (meta?.papers || []).filter((p) => p.textSource === 'pdf').length,
    yearsRange: meta?.yearsRange || null,
    fetchedAt: meta?.fetchedAt || null,
    papers: (meta?.papers || []).map((p) => ({
      rank: p.rank,
      title: p.title,
      authors: p.authors,
      year: p.year,
      citationCount: p.citationCount,
      venue: p.venue,
      textSource: p.textSource,
      charCount: p.charCount,
      pdfDownloaded: Boolean(p.pdfFile),
    })),
  };
}

function reconstructAbstract(invertedIndex) {
  if (!invertedIndex || typeof invertedIndex !== 'object') return '';
  const words = [];
  for (const [word, positions] of Object.entries(invertedIndex)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      words[pos] = word;
    }
  }
  return words.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

async function fetchJsonWithTimeout(url, timeoutMs = 15000, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'TexFlowStudio/1.0 (Academic Research LaTeX IDE)',
        Accept: 'application/json',
        ...headers,
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadPdfToFile(url, outPath, timeoutMs = 22000) {
  if (!url) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let targetUrl = String(url).trim();
    if (/arxiv\.org\/abs\//i.test(targetUrl)) {
      targetUrl = targetUrl.replace(/arxiv\.org\/abs\//i, 'arxiv.org/pdf/');
      if (!targetUrl.endsWith('.pdf')) targetUrl += '.pdf';
    }
    const res = await fetch(targetUrl, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TexFlowStudio/1.0; Academic Research)',
        Accept: 'application/pdf,*/*',
      },
    });
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4096 || !buf.subarray(0, 16).toString('latin1').includes('%PDF-')) {
      return false;
    }
    fs.writeFileSync(outPath, buf);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function searchArxivPdfByTitle(title) {
  if (!title || title.length < 8) return null;
  const cleanTitle = title.replace(/["'{}[\]():]/g, ' ').replace(/\s+/g, ' ').trim();
  const url = `https://export.arxiv.org/api/query?search_query=ti:${encodeURIComponent(`"${cleanTitle}"`)}&max_results=3`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const xml = await res.text();
    const entries = xml.split('<entry>').slice(1);
    const targetWords = new Set(cleanTitle.toLowerCase().split(/\s+/).filter((w) => w.length >= 4));
    for (const entry of entries) {
      const tMatch = entry.match(/<title>([\s\S]*?)<\/title>/);
      const idMatch = entry.match(/<id>https?:\/\/arxiv\.org\/abs\/([^<\s]+)<\/id>/i);
      if (!tMatch || !idMatch) continue;
      const candTitle = tMatch[1].replace(/\s+/g, ' ').trim().toLowerCase();
      let hits = 0;
      for (const w of targetWords) {
        if (candTitle.includes(w)) hits++;
      }
      if (targetWords.size > 0 && hits / targetWords.size >= 0.72) {
        const arxivId = idMatch[1].replace(/v\d+$/, '');
        return `https://arxiv.org/pdf/${arxivId}.pdf`;
      }
    }
  } catch {
    // ignore
  } finally {
    clearTimeout(timer);
  }
  return null;
}

async function convertPdfToText(pdfFullPath, txtFullPath) {
  try {
    await execFileAsync('pdftotext', ['-enc', 'UTF-8', '-nopgbrk', pdfFullPath, txtFullPath], {
      timeout: 25000,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (fs.existsSync(txtFullPath)) {
      const txt = fs.readFileSync(txtFullPath, 'utf8').replace(/\s+\n/g, '\n').trim();
      if (txt.length >= 250) {
        fs.writeFileSync(txtFullPath, txt, 'utf8');
        return txt;
      }
    }
  } catch {
    // fallback below
  }
  return '';
}

function buildStyleExcerptFromText(fullText, maxChars = 2600) {
  const clean = String(fullText || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (clean.length <= maxChars) return clean;
  // Take opening (title + abstract + intro structure, ~1600 chars) + section headings + conclusion (~1000 chars)
  const head = clean.slice(0, 1650).trim();
  const headings = clean
    .split('\n')
    .filter((l) => /^(?:[IVX]+\.|[0-9]+\.?[0-9]*)\s+[A-Z][A-Za-z0-9 ,:/-]{3,70}$/.test(l.trim()))
    .slice(0, 10)
    .join(' | ');
  const tail = clean.slice(Math.max(1650, clean.length - 850)).trim();
  return `${head}\n${headings ? `[Sections: ${headings}]\n` : ''}[...]\n${tail}`.slice(0, maxChars);
}

async function fetchTop10PapersMetadata(conferenceName) {
  const nowYear = new Date().getFullYear();
  // Use last 3 years window (if local clock is ahead of real publishing year, widen gracefully to cover the latest 3 active years)
  const effectiveMaxYear = Math.min(nowYear, 2026);
  const minYear = effectiveMaxYear - 3;

  const key = String(conferenceName || '').trim().toLowerCase();
  const aliases = CONFERENCE_SEARCH_ALIASES[key] || [conferenceName.trim()];
  const candidates = new Map(); // normalized title -> paper

  const addCandidate = (paper) => {
    if (!paper?.title) return;
    const norm = paper.title.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!norm || norm.length < 6) return;
    const existing = candidates.get(norm);
    if (!existing || (paper.citationCount || 0) > (existing.citationCount || 0)) {
      candidates.set(norm, {
        ...(existing || {}),
        ...paper,
        pdfUrl: paper.pdfUrl || existing?.pdfUrl || '',
        abstract: paper.abstract || existing?.abstract || '',
      });
    }
  };

  // 1. OpenAlex: resolve conference source IDs first, then fetch top-cited works from past 3 years
  const sourceIds = [];
  for (const alias of aliases.slice(0, 2)) {
    const srcJson = await fetchJsonWithTimeout(
      `https://api.openalex.org/sources?search=${encodeURIComponent(alias)}&per-page=5`
    );
    for (const s of srcJson?.results || []) {
      const shortId = String(s.id || '').replace(/^https?:\/\/openalex\.org\//i, '');
      if (shortId && !sourceIds.includes(shortId)) {
        const sName = `${s.display_name || ''} ${(s.abbreviated_title || '')}`.toLowerCase();
        const aliasWords = alias.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
        const matches = aliasWords.filter((w) => sName.includes(w)).length;
        if (matches >= Math.max(1, Math.floor(aliasWords.length * 0.5))) {
          sourceIds.push(shortId);
        }
      }
    }
    if (sourceIds.length >= 3) break;
  }

  if (sourceIds.length > 0) {
    const filter = `primary_location.source.id:${sourceIds.slice(0, 4).join('|')},publication_year:${minYear}-${effectiveMaxYear}`;
    const worksJson = await fetchJsonWithTimeout(
      `https://api.openalex.org/works?filter=${encodeURIComponent(filter)}&sort=cited_by_count:desc&per-page=35`
    );
    for (const w of worksJson?.results || []) {
      const pdfUrl =
        w.best_oa_location?.pdf_url ||
        w.primary_location?.pdf_url ||
        w.open_access?.oa_url ||
        '';
      addCandidate({
        id: String(w.id || '').split('/').pop() || `oa-${candidates.size + 1}`,
        title: w.display_name || w.title || '',
        authors: (w.authorships || [])
          .slice(0, 4)
          .map((a) => a.author?.display_name)
          .filter(Boolean)
          .join(', '),
        year: w.publication_year || effectiveMaxYear,
        citationCount: w.cited_by_count || 0,
        venue: w.primary_location?.source?.display_name || conferenceName,
        doi: String(w.doi || '').replace(/^https?:\/\/doi\.org\//i, ''),
        pdfUrl,
        abstract: reconstructAbstract(w.abstract_inverted_index),
      });
    }
  }

  // 2. Supplement with Semantic Scholar if fewer than 10 papers found (or to enrich PDF URLs)
  if (candidates.size < 12) {
    const venueQuery = aliases[0] || conferenceName;
    const s2Url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(
      venueQuery
    )}&venue=${encodeURIComponent(conferenceName)}&year=${minYear}-${effectiveMaxYear}&limit=25&fields=title,authors,year,citationCount,venue,openAccessPdf,abstract,externalIds`;
    const s2 = await fetchJsonWithTimeout(s2Url);
    for (const p of s2?.data || []) {
      const arxivId = p.externalIds?.ArXiv;
      const pdfUrl = p.openAccessPdf?.url || (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : '');
      addCandidate({
        id: p.paperId || `s2-${candidates.size + 1}`,
        title: p.title || '',
        authors: (p.authors || []).slice(0, 4).map((a) => a.name).filter(Boolean).join(', '),
        year: p.year || effectiveMaxYear,
        citationCount: p.citationCount || 0,
        venue: p.venue || conferenceName,
        doi: p.externalIds?.DOI || '',
        pdfUrl,
        abstract: p.abstract || '',
      });
    }
  }

  // 3. Crossref fallback (free, high-reliability venue citation sorting when OpenAlex/S2 rate-limit shared IPs)
  if (candidates.size < 10) {
    const GENERIC_VENUE_WORDS = new Set([
      'ieee', 'acm', 'proc', 'proceedings', 'international', 'conference', 'symposium',
      'annual', 'meeting', 'workshop', 'transactions', 'journal', 'advances', 'on', 'of', 'the', 'and', 'in', 'for', 'cvf',
    ]);
    const rawTrim = conferenceName.trim();
    const rawTokens = rawTrim.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const keyTokens = rawTokens.filter((t) => !GENERIC_VENUE_WORDS.has(t) && t.length >= 2);
    const aliasTokens = (aliases[0] || rawTrim)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => !GENERIC_VENUE_WORDS.has(t) && t.length >= 3);

    const venueMatchesItem = (containerStr) => {
      const low = String(containerStr || '').toLowerCase();
      if (!low) return false;
      // Match distinctive short acronym (e.g., ICML, CVPR, OSDI, SOSP) as a word boundary
      if (keyTokens.length > 0 && keyTokens.every((t) => new RegExp(`\\b${t}\\b`, 'i').test(low))) {
        return true;
      }
      // Or match >= 65% of distinctive full-name keywords
      if (aliasTokens.length > 0) {
        const hits = aliasTokens.filter((t) => low.includes(t)).length;
        if (hits >= Math.max(1, Math.ceil(aliasTokens.length * 0.65))) return true;
      }
      return false;
    };

    const crQueries = Array.from(new Set([rawTrim, aliases[0] || rawTrim])).slice(0, 2);
    for (const q of crQueries) {
      if (candidates.size >= 15) break;
      const crUrl = `https://api.crossref.org/works?query.container-title=${encodeURIComponent(
        q
      )}&filter=from-pub-date:${minYear}-01-01&sort=is-referenced-by-count&order=desc&rows=35`;
      const cr = await fetchJsonWithTimeout(crUrl, 15000, {
        'User-Agent': 'TexFlowStudio/1.0 (mailto:texflow@local.dev)',
      });
      for (const item of cr?.message?.items || []) {
        const title = Array.isArray(item.title) ? item.title[0] : item.title || '';
        if (!title || title.length < 6) continue;
        const venueStr =
          (Array.isArray(item['container-title']) ? item['container-title'][0] : item['container-title']) || '';
        if (!venueMatchesItem(venueStr)) continue;
        const year =
          item.published?.['date-parts']?.[0]?.[0] ||
          item.issued?.['date-parts']?.[0]?.[0] ||
          effectiveMaxYear;
        const authors = (item.author || [])
          .slice(0, 4)
          .map((a) => [a.given, a.family].filter(Boolean).join(' '))
          .filter(Boolean)
          .join(', ');
        const pdfLink = (item.link || []).find(
          (l) => /pdf/i.test(l['content-type'] || '') || /\.pdf$/i.test(l.URL || '')
        );
        const cleanAbs = String(item.abstract || '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        addCandidate({
          id: String(item.DOI || `cr-${candidates.size + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_'),
          title,
          authors,
          year,
          citationCount: item['is-referenced-by-count'] || 0,
          venue: venueStr || conferenceName,
          doi: item.DOI || '',
          pdfUrl: pdfLink?.URL || '',
          abstract: cleanAbs,
        });
      }
    }
  }

  // 4. Fallback OpenAlex general search if still fewer than 10 papers
  if (candidates.size < 10) {
    const q = aliases[0] || conferenceName;
    const worksJson = await fetchJsonWithTimeout(
      `https://api.openalex.org/works?search=${encodeURIComponent(q)}&filter=publication_year:${minYear}-${effectiveMaxYear}&sort=cited_by_count:desc&per-page=25`
    );
    for (const w of worksJson?.results || []) {
      addCandidate({
        id: String(w.id || '').split('/').pop() || `fb-${candidates.size + 1}`,
        title: w.display_name || w.title || '',
        authors: (w.authorships || []).slice(0, 4).map((a) => a.author?.display_name).filter(Boolean).join(', '),
        year: w.publication_year || effectiveMaxYear,
        citationCount: w.cited_by_count || 0,
        venue: w.primary_location?.source?.display_name || conferenceName,
        doi: String(w.doi || '').replace(/^https?:\/\/doi\.org\//i, ''),
        pdfUrl: w.best_oa_location?.pdf_url || w.open_access?.oa_url || '',
        abstract: reconstructAbstract(w.abstract_inverted_index),
      });
    }
  }

  const top10 = Array.from(candidates.values())
    .sort((a, b) => (b.citationCount || 0) - (a.citationCount || 0))
    .slice(0, 10)
    .map((p, idx) => ({ ...p, rank: idx + 1 }));

  return { top10, yearsRange: `${minYear}-${effectiveMaxYear}` };
}

/**
 * Download & convert to text the top 10 most cited papers of `conferenceName` in the past 3 years.
 * Cached in conference-corpus/<slug>/ so projects targeting the same conference reuse it instantly.
 */
export async function ensureConferenceCorpus(conferenceName, options = {}, onProgress = null) {
  const cleanName = String(conferenceName || '').trim();
  if (!cleanName) return getConferenceCorpusStatus('');

  const { force = false } = options;
  const slug = slugifyConference(cleanName);
  const dir = getConferenceCorpusDir(cleanName);
  const metaPath = path.join(dir, 'corpus.json');

  if (!force && fs.existsSync(metaPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (existing?.papers?.length >= 5) {
        return getConferenceCorpusStatus(cleanName);
      }
    } catch {
      // rebuild
    }
  }

  if (activeJobs.get(slug)?.running) {
    return activeJobs.get(slug).promise;
  }

  const job = {
    running: true,
    total: 10,
    completed: 0,
    currentTitle: `Finding top 10 cited papers in ${cleanName}...`,
    stage: 'searching',
    promise: null,
  };

  const run = async () => {
    try {
      onProgress?.({
        type: 'conference-corpus-progress',
        conference: cleanName,
        slug,
        running: true,
        completed: 0,
        total: 10,
        stage: 'searching',
        currentTitle: job.currentTitle,
      });

      const { top10, yearsRange } = await fetchTop10PapersMetadata(cleanName);
      job.total = Math.max(1, top10.length);
      job.stage = 'downloading';

      const processed = [];
      for (let i = 0; i < top10.length; i++) {
        const paper = top10[i];
        job.currentTitle = paper.title;
        onProgress?.({
          type: 'conference-corpus-progress',
          conference: cleanName,
          slug,
          running: true,
          completed: i,
          total: top10.length,
          stage: 'downloading',
          currentTitle: paper.title,
        });

        const safeFileBase = `${String(i + 1).padStart(2, '0')}_${String(paper.id || i)
          .replace(/[^a-zA-Z0-9_-]/g, '')
          .slice(0, 28)}`;
        const pdfFile = `pdfs/${safeFileBase}.pdf`;
        const textFile = `texts/${safeFileBase}.txt`;
        const pdfFull = path.join(dir, pdfFile);
        const textFull = path.join(dir, textFile);

        let pdfOk = fs.existsSync(pdfFull) && fs.statSync(pdfFull).size > 4096;
        if (!pdfOk) {
          let pdfUrl = paper.pdfUrl;
          if (pdfUrl) {
            pdfOk = await downloadPdfToFile(pdfUrl, pdfFull);
          }
          if (!pdfOk) {
            const arxivUrl = await searchArxivPdfByTitle(paper.title);
            if (arxivUrl) {
              pdfOk = await downloadPdfToFile(arxivUrl, pdfFull);
              if (pdfOk) paper.pdfUrl = arxivUrl;
            }
          }
        }

        let extractedText = '';
        let textSource = 'abstract-fallback';

        if (pdfOk) {
          extractedText = await convertPdfToText(pdfFull, textFull);
          if (extractedText.length >= 250) {
            textSource = 'pdf';
          }
        }

        if (!extractedText) {
          extractedText = `Title: ${paper.title}\nAuthors: ${paper.authors}\nVenue: ${paper.venue} (${paper.year})\nCitations: ${paper.citationCount}\n\nAbstract:\n${paper.abstract || '(Abstract unavailable)'}`;
          fs.writeFileSync(textFull, extractedText, 'utf8');
        }

        const excerpt = buildStyleExcerptFromText(extractedText, 2400);
        processed.push({
          rank: i + 1,
          id: paper.id,
          title: paper.title,
          authors: paper.authors,
          year: paper.year,
          citationCount: paper.citationCount,
          venue: paper.venue,
          doi: paper.doi || '',
          pdfUrl: paper.pdfUrl || '',
          pdfFile: pdfOk ? pdfFile : null,
          textFile,
          textSource,
          charCount: extractedText.length,
          excerpt,
        });

        job.completed = i + 1;
      }

      const corpusData = {
        conference: cleanName,
        slug,
        yearsRange,
        fetchedAt: Date.now(),
        papers: processed,
      };
      fs.writeFileSync(metaPath, JSON.stringify(corpusData, null, 2), 'utf8');

      const status = getConferenceCorpusStatus(cleanName);
      onProgress?.({
        type: 'conference-corpus-done',
        conference: cleanName,
        slug,
        status,
      });
      return status;
    } finally {
      job.running = false;
      activeJobs.delete(slug);
    }
  };

  job.promise = run();
  activeJobs.set(slug, job);
  return job.promise;
}

/**
 * Build prompt text from the conference's top 10 most cited papers (past 3 years, converted to text).
 * ONLY used in Organize / Outline mode — NEVER used in Edit mode!
 */
export function buildConferenceCorpusPromptContext(conferenceName, maxTotalChars = 26000) {
  const cleanName = String(conferenceName || '').trim();
  if (!cleanName) {
    return { conference: '', paperCount: 0, textBlock: '(No target conference selected yet.)' };
  }
  const slug = slugifyConference(cleanName);
  const metaPath = path.join(CONFERENCE_CORPUS_ROOT, slug, 'corpus.json');
  if (!fs.existsSync(metaPath)) {
    return {
      conference: cleanName,
      paperCount: 0,
      textBlock: `(Top 10 cited papers for "${cleanName}" are still downloading/converting; follow standard ${cleanName} academic writing conventions.)`,
    };
  }

  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const papers = meta.papers || [];
    const perPaperBudget = Math.max(1200, Math.floor(maxTotalChars / Math.max(1, papers.length)));
    const blocks = [];

    for (const p of papers) {
      let body = p.excerpt || '';
      if (!body && p.textFile) {
        const full = path.join(CONFERENCE_CORPUS_ROOT, slug, p.textFile);
        if (fs.existsSync(full)) {
          body = buildStyleExcerptFromText(fs.readFileSync(full, 'utf8'), perPaperBudget);
        }
      }
      blocks.push(
        `--- TOP #${p.rank} CITED ${cleanName} PAPER (${p.year}, ${p.citationCount} citations, source=${p.textSource}) ---\nTitle: ${p.title}\nAuthors: ${p.authors}\n${body.slice(0, perPaperBudget)}`
      );
    }

    return {
      conference: cleanName,
      yearsRange: meta.yearsRange,
      paperCount: papers.length,
      textBlock: blocks.join('\n\n'),
    };
  } catch {
    return { conference: cleanName, paperCount: 0, textBlock: '' };
  }
}
