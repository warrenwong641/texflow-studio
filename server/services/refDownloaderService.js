import fs from 'fs';
import path from 'path';
import { getRefLibraryDir, getReferencePapers, listAllFilesFlat, sanitizeProjectId } from './projectService.js';
import { findReferencePdfWithGemini, resolvePaperMetadataWithGemini } from './aiService.js';

const USER_AGENT = 'TexFlowStudio/1.0 (Local LaTeX IDE; mailto:texflow-studio@local.invalid)';
const activeJobs = new Map();

function normalizeTitleTokens(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !['the', 'and', 'for', 'with', 'from', 'into', 'that', 'this'].includes(w));
}

function titleSimilarity(a, b) {
  const ta = new Set(normalizeTitleTokens(a));
  const tb = new Set(normalizeTitleTokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let overlap = 0;
  for (const t of ta) {
    if (tb.has(t)) overlap++;
  }
  return overlap / Math.min(ta.size, tb.size);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 18000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        ...(options.headers || {}),
      },
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Attempt to download a URL and verify it is a genuine PDF (%PDF- header, >= 2KB).
 */
async function tryFetchPdfBuffer(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await fetchWithTimeout(
      url,
      { headers: { Accept: 'application/pdf,application/octet-stream;q=0.9,*/*;q=0.5' } },
      25000
    );
    if (!res.ok) return null;
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.length < 2048) return null;
    const head = buf.subarray(0, 1024).toString('latin1');
    if (!head.includes('%PDF-')) return null;
    return buf;
  } catch {
    return null;
  }
}

async function resolveCandidatesFromOpenAlex(citation) {
  const urls = [];
  try {
    let work = null;
    if (citation.doi) {
      const r = await fetchWithTimeout(
        `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(citation.doi)}`,
        {},
        12000
      );
      if (r.ok) work = await r.json();
    } else if (citation.title && citation.title.length >= 6) {
      const r = await fetchWithTimeout(
        `https://api.openalex.org/works?search=${encodeURIComponent(citation.title)}&per-page=4`,
        {},
        12000
      );
      if (r.ok) {
        const data = await r.json();
        const results = data?.results || [];
        work = results.find((w) => titleSimilarity(citation.title, w.title || '') >= 0.72) || null;
      }
    }

    if (work) {
      const candidateUrls = [
        work.best_oa_location?.pdf_url,
        work.primary_location?.pdf_url,
        work.open_access?.oa_url,
        ...(work.locations || []).map((l) => l?.pdf_url),
      ].filter(Boolean);

      for (const u of candidateUrls) {
        const arxivMatch = String(u).match(/arxiv\.org\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
        if (arxivMatch) {
          urls.push({ url: `https://arxiv.org/pdf/${arxivMatch[1]}.pdf`, source: 'OpenAlex->arXiv' });
        } else {
          urls.push({ url: u, source: 'OpenAlex OA' });
        }
      }
    }
  } catch {
    // ignore network error
  }
  return urls;
}

async function resolveCandidatesFromArxivTitle(citation) {
  const urls = [];
  if (!citation.title || citation.title.length < 6) return urls;
  try {
    const cleanTitle = citation.title.replace(/["\\]/g, ' ').trim();
    const q = `ti:"${cleanTitle}"`;
    const r = await fetchWithTimeout(
      `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(q)}&max_results=4`,
      {},
      14000
    );
    if (!r.ok) return urls;
    const xml = await r.text();
    const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
    let m;
    while ((m = entryRegex.exec(xml)) !== null) {
      const block = m[1];
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
      const idMatch = block.match(/<id>([\s\S]*?)<\/id>/);
      if (!titleMatch || !idMatch) continue;
      const entryTitle = titleMatch[1].replace(/\s+/g, ' ').trim();
      const sim = titleSimilarity(citation.title, entryTitle);
      if (sim >= 0.72) {
        const absUrl = idMatch[1].trim();
        const arxivIdMatch = absUrl.match(/arxiv\.org\/abs\/([^\s<]+)/i);
        if (arxivIdMatch) {
          urls.push({
            url: `https://arxiv.org/pdf/${arxivIdMatch[1]}.pdf`,
            source: 'arXiv',
          });
        }
      }
    }
  } catch {
    // ignore
  }
  return urls;
}

async function resolveCandidatesFromSemanticScholar(citation) {
  const urls = [];
  if (!citation.title || citation.title.length < 6) return urls;
  try {
    const r = await fetchWithTimeout(
      `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(citation.title)}&limit=3&fields=title,openAccessPdf,externalIds`,
      {},
      12000
    );
    if (!r.ok) return urls;
    const data = await r.json();
    const match = (data?.data || []).find((p) => titleSimilarity(citation.title, p.title || '') >= 0.72);
    if (match) {
      if (match.externalIds?.ArXiv) {
        urls.push({ url: `https://arxiv.org/pdf/${match.externalIds.ArXiv}.pdf`, source: 'SemanticScholar->arXiv' });
      }
      if (match.openAccessPdf?.url) {
        urls.push({ url: match.openAccessPdf.url, source: 'Semantic Scholar OA' });
      }
    }
  } catch {
    // ignore
  }
  return urls;
}

async function resolveCandidatesFromUnpaywall(citation) {
  const urls = [];
  if (!citation.doi) return urls;
  try {
    const r = await fetchWithTimeout(
      `https://api.unpaywall.org/v2/${encodeURIComponent(citation.doi)}?email=texflow-studio@local.invalid`,
      {},
      12000
    );
    if (!r.ok) return urls;
    const data = await r.json();
    const pdfUrl = data?.best_oa_location?.url_for_pdf;
    if (pdfUrl) urls.push({ url: pdfUrl, source: 'Unpaywall' });
  } catch {
    // ignore
  }
  return urls;
}

/**
 * Download a single citation's PDF into the separate reference-pdfs/<projectId>/ folder.
 */
export async function downloadCitationPdf(projectId, citation, options = {}) {
  const { force = false } = options;
  const safeId = sanitizeProjectId(projectId);
  const refDir = getRefLibraryDir(safeId);

  if (!force && citation.pdfPath && citation.pdfName) {
    const existingPath = path.join(refDir, citation.pdfName);
    if (fs.existsSync(existingPath) && fs.statSync(existingPath).size >= 2048) {
      return {
        key: citation.key,
        title: citation.title,
        status: 'exists',
        filename: citation.pdfName,
        pdfPath: citation.pdfPath,
        source: 'local',
        bytes: fs.statSync(existingPath).size,
        message: 'Already in reference library',
      };
    }
  }

  const candidates = [];
  const seenUrls = new Set();
  const addCandidate = (url, source) => {
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    candidates.push({ url, source });
  };

  // 1. Direct arXiv ID from .bib
  if (citation.arxivId) {
    addCandidate(`https://arxiv.org/pdf/${citation.arxivId}.pdf`, 'arXiv (BibTeX)');
  }

  // 2. Direct PDF URL from .bib
  if (citation.pdfUrl) addCandidate(citation.pdfUrl, 'BibTeX pdf field');
  if (citation.url) {
    const arxivUrlMatch = citation.url.match(/arxiv\.org\/abs\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
    if (arxivUrlMatch) {
      addCandidate(`https://arxiv.org/pdf/${arxivUrlMatch[1]}.pdf`, 'arXiv (URL)');
    } else {
      addCandidate(citation.url, 'BibTeX URL');
    }
  }

  const tryAll = async (list) => {
    for (const item of list) {
      const buf = await tryFetchPdfBuffer(item.url);
      if (buf) return { buf, source: item.source, url: item.url };
    }
    return null;
  };

  let found = await tryAll(candidates);

  // 3. Query arXiv API by title (fast & reliable for CS/math/physics papers)
  if (!found) {
    const arxivCands = await resolveCandidatesFromArxivTitle(citation);
    found = await tryAll(arxivCands);
  }

  // 4. Query OpenAlex (DOI or title)
  if (!found) {
    const oaCands = await resolveCandidatesFromOpenAlex(citation);
    found = await tryAll(oaCands);
  }

  // 5. Query Unpaywall (DOI)
  if (!found && citation.doi) {
    const upCands = await resolveCandidatesFromUnpaywall(citation);
    found = await tryAll(upCands);
  }

  // 6. Query Semantic Scholar
  if (!found) {
    const s2Cands = await resolveCandidatesFromSemanticScholar(citation);
    found = await tryAll(s2Cands);
  }

  // 7. Gemini-Assisted Reference Discovery (resolves canonical title, arXiv ID, DOI, and open-access PDF URLs)
  if (!found) {
    const aiHint = await findReferencePdfWithGemini(citation, projectId);
    if (aiHint) {
      const aiDirectCands = [];
      if (aiHint.arxivId) {
        aiDirectCands.push({
          url: `https://arxiv.org/pdf/${aiHint.arxivId}.pdf`,
          source: 'Gemini -> arXiv',
        });
      }
      for (const u of aiHint.pdfUrls || []) {
        const axm = u.match(/arxiv\.org\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
        if (axm) {
          aiDirectCands.push({ url: `https://arxiv.org/pdf/${axm[1]}.pdf`, source: 'Gemini -> arXiv' });
        } else {
          aiDirectCands.push({ url: u, source: 'Gemini Direct PDF' });
        }
      }
      found = await tryAll(aiDirectCands);

      // If Gemini resolved a better canonical title or DOI, re-query OpenAlex / Unpaywall / arXiv
      if (!found && (aiHint.doi || aiHint.canonicalTitle)) {
        const enriched = {
          ...citation,
          doi: citation.doi || aiHint.doi || '',
          title: aiHint.canonicalTitle || citation.title,
        };
        const [oa2, ax2, up2] = await Promise.all([
          resolveCandidatesFromOpenAlex(enriched),
          resolveCandidatesFromArxivTitle(enriched),
          enriched.doi ? resolveCandidatesFromUnpaywall(enriched) : Promise.resolve([]),
        ]);
        const merged = [...ax2, ...oa2, ...up2].map((c) => ({ ...c, source: `Gemini + ${c.source}` }));
        found = await tryAll(merged);
      }
    }
  }

  if (!found) {
    return {
      key: citation.key,
      title: citation.title,
      status: 'not_found',
      filename: null,
      pdfPath: null,
      source: null,
      bytes: 0,
      message: 'No open-access PDF found automatically (may be paywalled or a book — upload manually if you have a copy)',
    };
  }

  const safeKey = citation.key.replace(/[^a-zA-Z0-9._-]/g, '_');
  const filename = `${safeKey}.pdf`;
  const destPath = path.join(refDir, filename);
  fs.writeFileSync(destPath, found.buf);

  return {
    key: citation.key,
    title: citation.title,
    status: 'downloaded',
    filename,
    pdfPath: `ref:${filename}`,
    source: found.source,
    url: found.url,
    bytes: found.buf.length,
    message: `Downloaded from ${found.source} (${Math.round(found.buf.length / 1024)} KB)`,
  };
}

export function getRefDownloadStatus(projectId) {
  const safeId = sanitizeProjectId(projectId);
  return activeJobs.get(safeId) || { running: false };
}

/**
 * Automatically download all missing (or forced) reference PDFs for a project
 * into the separate reference-pdfs/<projectId>/ folder.
 */
export async function downloadAllReferencePdfs(projectId, projectDir, options = {}, onProgress = null) {
  const safeId = sanitizeProjectId(projectId);
  const { force = false, onlyKeys = null } = options;

  if (activeJobs.get(safeId)?.running && !onlyKeys) {
    return activeJobs.get(safeId).promise;
  }

  const refs = getReferencePapers(safeId, projectDir);
  let targets = refs.citations || [];
  if (Array.isArray(onlyKeys) && onlyKeys.length > 0) {
    const keySet = new Set(onlyKeys);
    targets = targets.filter((c) => keySet.has(c.key));
  }

  const jobState = {
    running: true,
    total: targets.length,
    completed: 0,
    downloaded: 0,
    existing: 0,
    notFound: 0,
    results: [],
    promise: null,
  };

  const run = async () => {
    try {
      onProgress?.({
        type: 'ref-download-progress',
        projectId: safeId,
        running: true,
        total: targets.length,
        completed: 0,
        currentKey: targets[0]?.key || null,
      });

      for (const citation of targets) {
        onProgress?.({
          type: 'ref-download-progress',
          projectId: safeId,
          running: true,
          total: targets.length,
          completed: jobState.completed,
          currentKey: citation.key,
          currentTitle: citation.title,
        });

        const res = await downloadCitationPdf(safeId, citation, { force });
        jobState.results.push(res);
        jobState.completed += 1;
        if (res.status === 'downloaded') jobState.downloaded += 1;
        else if (res.status === 'exists') jobState.existing += 1;
        else jobState.notFound += 1;

        onProgress?.({
          type: 'ref-download-progress',
          projectId: safeId,
          running: jobState.completed < targets.length,
          total: targets.length,
          completed: jobState.completed,
          lastResult: res,
        });
      }

      const summary = {
        projectId: safeId,
        refDir: refs.refDir,
        refDirRelative: refs.refDirRelative,
        total: targets.length,
        downloaded: jobState.downloaded,
        existing: jobState.existing,
        notFound: jobState.notFound,
        results: jobState.results,
      };

      onProgress?.({
        type: 'ref-download-done',
        projectId: safeId,
        summary,
      });

      return summary;
    } finally {
      jobState.running = false;
      activeJobs.delete(safeId);
    }
  };

  jobState.promise = run();
  if (!onlyKeys) activeJobs.set(safeId, jobState);
  return jobState.promise;
}

function makeBibKey(authors, year, title) {
  const firstAuthor = Array.isArray(authors) && authors.length > 0 ? authors[0] : 'paper';
  const lastName = firstAuthor
    .split(/[\s,]+/)
    .filter(Boolean)
    .pop()
    ?.toLowerCase()
    .replace(/[^a-z]/g, '') || 'paper';
  const yr = String(year || '').match(/\d{4}/)?.[0] || '';
  const firstWord =
    normalizeTitleTokens(title)[0]?.replace(/[^a-z0-9]/g, '') ||
    String(title || '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 8) ||
    'ref';
  return `${lastName}${yr}${firstWord}`;
}

function escapeBibValue(v) {
  return String(v || '').replace(/\s+/g, ' ').trim();
}

function formatBibtexEntry(meta, key) {
  const type = ['article', 'inproceedings', 'book', 'misc', 'phdthesis', 'techreport'].includes(meta.entryType)
    ? meta.entryType
    : meta.venue && /conference|proceedings|neurips|icml|iclr|cvpr|acl|emnlp|aaai|sigir|kdd/i.test(meta.venue)
      ? 'inproceedings'
      : 'article';

  const authorStr = Array.isArray(meta.authors) && meta.authors.length > 0
    ? meta.authors.join(' and ')
    : 'Unknown Author';

  const lines = [`@${type}{${key},`, `  title     = {${escapeBibValue(meta.title)}},`, `  author    = {${escapeBibValue(authorStr)}},`];
  if (meta.venue) {
    const venueField = type === 'inproceedings' ? 'booktitle' : type === 'book' ? 'publisher' : 'journal';
    lines.push(`  ${venueField.padEnd(9)} = {${escapeBibValue(meta.venue)}},`);
  }
  if (meta.year) lines.push(`  year      = {${escapeBibValue(meta.year)}},`);
  if (meta.doi) lines.push(`  doi       = {${escapeBibValue(meta.doi)}},`);
  if (meta.arxivId) {
    lines.push(`  eprint    = {${escapeBibValue(meta.arxivId)}},`);
    lines.push(`  archivePrefix = {arXiv},`);
  }
  if (meta.url && !meta.arxivId) lines.push(`  url       = {${escapeBibValue(meta.url)}},`);

  // Strip trailing comma on last field
  lines[lines.length - 1] = lines[lines.length - 1].replace(/,$/, '');
  lines.push('}');
  return lines.join('\n');
}

async function fetchMetadataFromArxivId(arxivId) {
  try {
    const clean = arxivId.replace(/^arXiv:/i, '').trim();
    const r = await fetchWithTimeout(
      `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(clean)}`,
      {},
      12000
    );
    if (!r.ok) return null;
    const xml = await r.text();
    const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/);
    if (!entryMatch) return null;
    const block = entryMatch[1];
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
    const publishedMatch = block.match(/<published>(\d{4})/);
    const authorMatches = [...block.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((m) =>
      m[1].replace(/\s+/g, ' ').trim()
    );
    const doiMatch = block.match(/<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
    if (!title || /^Error$/i.test(title)) return null;
    return {
      title,
      authors: authorMatches,
      year: publishedMatch ? publishedMatch[1] : '',
      venue: 'arXiv preprint',
      entryType: 'article',
      doi: doiMatch ? doiMatch[1].trim() : '',
      arxivId: clean,
      url: `https://arxiv.org/abs/${clean}`,
      source: 'arXiv',
    };
  } catch {
    return null;
  }
}

async function fetchMetadataFromOpenAlexQuery(query, isDoi = false) {
  try {
    const endpoint = isDoi
      ? `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(query)}`
      : `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=3`;
    const r = await fetchWithTimeout(endpoint, {}, 12000);
    if (!r.ok) return null;
    const data = await r.json();
    const work = isDoi ? data : (data?.results || [])[0];
    if (!work || !work.title) return null;

    const authors = (work.authorships || [])
      .map((a) => a?.author?.display_name)
      .filter(Boolean)
      .slice(0, 20);
    const doi = String(work.doi || '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim();
    const venue = work.primary_location?.source?.display_name || '';
    const candidateUrls = [
      work.best_oa_location?.pdf_url,
      work.primary_location?.pdf_url,
      work.open_access?.oa_url,
      ...(work.locations || []).map((l) => l?.pdf_url),
    ].filter(Boolean);

    let arxivId = '';
    for (const u of [doi, ...candidateUrls, work.ids?.openalex]) {
      const m = String(u || '').match(/(?:arxiv\.org\/(?:abs|pdf)\/|10\.48550\/arXiv\.)([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
      if (m) {
        arxivId = m[1];
        break;
      }
    }

    return {
      title: String(work.title).trim(),
      authors,
      year: work.publication_year ? String(work.publication_year) : '',
      venue,
      entryType: work.type === 'book' ? 'book' : /proceedings|conference/i.test(venue) ? 'inproceedings' : 'article',
      doi,
      arxivId,
      url: candidateUrls[0] || '',
      source: 'OpenAlex',
    };
  } catch {
    return null;
  }
}

async function fetchMetadataFromArxivSearch(query) {
  try {
    const clean = query.replace(/["\\]/g, ' ').trim();
    const r = await fetchWithTimeout(
      `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(clean)}&max_results=3`,
      {},
      12000
    );
    if (!r.ok) return null;
    const xml = await r.text();
    const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/);
    if (!entryMatch) return null;
    const block = entryMatch[1];
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
    const idMatch = block.match(/<id>([\s\S]*?)<\/id>/);
    const publishedMatch = block.match(/<published>(\d{4})/);
    const authorMatches = [...block.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((m) =>
      m[1].replace(/\s+/g, ' ').trim()
    );
    const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
    const arxivMatch = idMatch?.[1]?.match(/arxiv\.org\/abs\/([^\s<]+)/i);
    if (!title || !arxivMatch) return null;
    return {
      title,
      authors: authorMatches,
      year: publishedMatch ? publishedMatch[1] : '',
      venue: 'arXiv preprint',
      entryType: 'article',
      doi: '',
      arxivId: arxivMatch[1].replace(/v\d+$/, ''),
      url: `https://arxiv.org/abs/${arxivMatch[1]}`,
      source: 'arXiv',
    };
  } catch {
    return null;
  }
}

/**
 * Type any paper title, short name, arXiv ID, or DOI:
 * 1) Resolves full bibliographic metadata (arXiv / OpenAlex / Gemini)
 * 2) Appends a clean BibTeX entry to the project's .bib file (avoiding duplicates)
 * 3) Downloads the paper's PDF into the separate reference-pdfs/<project>/ folder
 */
export async function addPaperToBibAndPdf(projectId, projectDir, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query) throw new Error('Please type a paper title, arXiv ID, or DOI.');

  const safeId = sanitizeProjectId(projectId);
  let meta = null;

  // 1. Direct arXiv ID or arXiv URL
  const arxivMatch = query.match(/(?:arxiv\.org\/(?:abs|pdf)\/|arXiv:)?([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
  if (arxivMatch) {
    meta = await fetchMetadataFromArxivId(arxivMatch[1]);
  }

  // 2. Direct DOI
  const doiMatch = query.match(/(?:https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/[^\s]+)/i);
  if (!meta && doiMatch) {
    meta = await fetchMetadataFromOpenAlexQuery(doiMatch[1], true);
  }

  // 3. Try OpenAlex + arXiv search for full titles; use Gemini if query looks short/informal or no strong title match
  if (!meta) {
    const oaMeta = await fetchMetadataFromOpenAlexQuery(query, false);
    if (oaMeta && titleSimilarity(query, oaMeta.title) >= 0.65) {
      meta = oaMeta;
    } else {
      const geminiMeta = await resolvePaperMetadataWithGemini(query, safeId);
      if (geminiMeta) {
        // Enrich Gemini's resolved arXiv ID / DOI via authoritative metadata when possible
        if (geminiMeta.arxivId) {
          meta = (await fetchMetadataFromArxivId(geminiMeta.arxivId)) || geminiMeta;
          if (!meta.venue && geminiMeta.venue) meta.venue = geminiMeta.venue;
          if (!meta.doi && geminiMeta.doi) meta.doi = geminiMeta.doi;
        } else if (geminiMeta.doi) {
          meta = (await fetchMetadataFromOpenAlexQuery(geminiMeta.doi, true)) || geminiMeta;
        } else {
          meta = geminiMeta;
        }
      } else {
        meta = oaMeta || (await fetchMetadataFromArxivSearch(query));
      }
    }
  }

  if (!meta || !meta.title) {
    throw new Error(`Could not find paper metadata for "${query}". Try pasting the full title, arXiv ID, or DOI.`);
  }

  // Locate target .bib file (prefer references.bib, else first .bib, else create references.bib)
  const flat = listAllFilesFlat(projectDir);
  const bibFileObj =
    flat.find((f) => f.path.toLowerCase() === 'references.bib') ||
    flat.find((f) => f.ext === '.bib');
  const bibRelPath = bibFileObj ? bibFileObj.path : 'references.bib';
  const bibFullPath = path.join(projectDir, bibRelPath);
  const existingBibText = fs.existsSync(bibFullPath) ? fs.readFileSync(bibFullPath, 'utf8') : '';

  // Check if this paper already exists in references.bib
  const currentRefs = getReferencePapers(safeId, projectDir);
  const duplicate = (currentRefs.citations || []).find((c) => {
    if (meta.doi && c.doi && c.doi.toLowerCase() === meta.doi.toLowerCase()) return true;
    if (meta.arxivId && c.arxivId && c.arxivId.replace(/v\d+$/, '') === meta.arxivId.replace(/v\d+$/, '')) return true;
    return titleSimilarity(meta.title, c.title) >= 0.88;
  });

  let citationKey;
  let addedToBib = false;
  let bibtex = '';
  let updatedBibContent = existingBibText;

  if (duplicate) {
    citationKey = duplicate.key;
  } else {
    let baseKey = makeBibKey(meta.authors, meta.year, meta.title);
    citationKey = baseKey;
    const existingKeys = new Set((currentRefs.citations || []).map((c) => c.key.toLowerCase()));
    let suffix = 2;
    while (existingKeys.has(citationKey.toLowerCase())) {
      citationKey = `${baseKey}_${suffix++}`;
    }

    bibtex = formatBibtexEntry(meta, citationKey);
    const separator = existingBibText.trim().length > 0 ? '\n\n' : '';
    updatedBibContent = `${existingBibText.trimEnd()}${separator}${bibtex}\n`;
    fs.writeFileSync(bibFullPath, updatedBibContent, 'utf8');
    addedToBib = true;
  }

  // Now immediately download the paper's PDF into the separate reference-pdfs/<project>/ folder
  const refreshed = getReferencePapers(safeId, projectDir);
  const citObj = refreshed.citations.find((c) => c.key === citationKey) || {
    key: citationKey,
    title: meta.title,
    author: (meta.authors || []).join(' and '),
    year: meta.year,
    doi: meta.doi,
    arxivId: meta.arxivId,
    url: meta.url,
    pdfUrl: '',
  };

  const pdfResult = await downloadCitationPdf(safeId, citObj, { force: false });
  const finalReferences = getReferencePapers(safeId, projectDir);

  return {
    key: citationKey,
    title: meta.title,
    bibFile: bibRelPath,
    bibContent: updatedBibContent,
    addedToBib,
    bibtex,
    pdfResult,
    references: finalReferences,
  };
}
