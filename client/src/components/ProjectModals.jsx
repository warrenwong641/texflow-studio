import React, { useEffect, useState, useRef } from 'react';
import {
  X,
  FolderPlus,
  Upload,
  FileCode2,
  BookOpen,
  Award,
  Loader2,
  RefreshCw,
  CheckCircle2,
  Sparkles,
} from 'lucide-react';
import { api } from '../utils/api';

const CONFERENCE_PRESETS = [
  'NeurIPS',
  'ICML',
  'ICLR',
  'CVPR',
  'ACL',
  'EMNLP',
  'AAAI',
  'ICCV',
  'KDD',
  'IEEE INFOCOM',
  'ACM CCS',
  'SIGCOMM',
];

export function NewProjectModal({ open, onClose, onCreated, onNotify }) {
  const [name, setName] = useState('');
  const [conference, setConference] = useState('NeurIPS');
  const [texContent, setTexContent] = useState('');
  const [texFilename, setTexFilename] = useState('');
  const [bibContent, setBibContent] = useState('');
  const [bibFilename, setBibFilename] = useState('references.bib');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const texInputRef = useRef(null);
  const bibInputRef = useRef(null);

  useEffect(() => {
    if (open) {
      setError('');
    }
  }, [open]);

  if (!open) return null;

  const bibEntryCount = (bibContent.match(/@[a-zA-Z]+\s*\{/g) || []).length;
  const texLineCount = texContent ? texContent.split('\n').length : 0;
  const canSubmit =
    !submitting &&
    name.trim().length > 0 &&
    conference.trim().length > 0 &&
    texContent.trim().length > 0 &&
    bibContent.trim().length > 0;

  const handleFileLoad = (file, target) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      if (target === 'tex') {
        setTexContent(text);
        setTexFilename(file.name);
        if (!name.trim()) {
          const base = file.name.replace(/\.tex$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '-');
          if (base && base.toLowerCase() !== 'main') setName(base);
        }
      } else {
        setBibContent(text);
        setBibFilename(file.name || 'references.bib');
      }
    };
    reader.readAsText(file);
  };

  const handleCreate = async (e) => {
    e?.preventDefault();
    if (!canSubmit) {
      setError('Please fill in project name, target conference, .tex content, and .bib content.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const res = await api.createProject({
        name: name.trim(),
        conference: conference.trim(),
        texContent,
        bibContent,
        bibFilename,
      });
      setName('');
      setTexContent('');
      setTexFilename('');
      setBibContent('');
      setBibFilename('references.bib');
      onCreated?.(res.project, res.conferenceCorpus);
      onClose?.();
    } catch (err) {
      setError(err.message);
      onNotify?.(err.message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ width: 740, maxWidth: '94vw', maxHeight: '90vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FolderPlus size={16} style={{ color: 'var(--accent)' }} />
            <strong>Create New Paper Project</strong>
            <span className="badge badge-accent">Starts in Outline Mode</span>
          </div>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleCreate} className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {error && <div className="warning-banner">{error}</div>}

          {/* Row 1: Project Name & Target Conference */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div>
              <label className="field-label">Project Name *</label>
              <input
                className="input"
                placeholder="e.g. neurips-sparse-attention"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoFocus
              />
            </div>

            <div>
              <label className="field-label">Target Conference *</label>
              <input
                className="input"
                placeholder="e.g. NeurIPS, ICML, ICLR, CVPR, ACL..."
                value={conference}
                onChange={(e) => setConference(e.target.value)}
              />
            </div>
          </div>

          {/* Quick Conference Chips */}
          <div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 6 }}>
              {CONFERENCE_PRESETS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`btn btn-sm ${conference.trim().toLowerCase() === c.toLowerCase() ? 'btn-primary' : ''}`}
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  onClick={() => setConference(c)}
                >
                  {c}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              TexFlow will automatically download and convert the <strong>top 10 most cited papers</strong> from{' '}
              <strong>{conference.trim() || 'your target conference'}</strong> (past 3 years) into text for{' '}
              <strong>Outline / Organize Mode</strong> only (not used in Edit Mode).
            </div>
          </div>

          {/* Row 2: Initial .tex + .bib inputs */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            {/* .tex input */}
            <div
              className="ref-card"
              style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 0 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 12 }}>
                  <FileCode2 size={13} style={{ color: 'var(--accent)' }} />
                  Initial .tex Content *
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-soft"
                  style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                  onClick={() => texInputRef.current?.click()}
                >
                  <Upload size={11} /> {texFilename || 'Upload .tex'}
                </button>
              </div>
              <textarea
                className="textarea mono"
                rows={9}
                style={{ fontSize: 11, resize: 'vertical' }}
                placeholder="Upload a .tex file or paste your full LaTeX manuscript here..."
                value={texContent}
                onChange={(e) => setTexContent(e.target.value)}
              />
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                <span>Will be parsed into draggable blocks in Outline Mode</span>
                <span className="mono">{texLineCount} lines</span>
              </div>
              <input
                ref={texInputRef}
                type="file"
                accept=".tex,text/plain"
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleFileLoad(e.target.files?.[0], 'tex');
                  e.target.value = '';
                }}
              />
            </div>

            {/* .bib input */}
            <div
              className="ref-card"
              style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 0 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 12 }}>
                  <BookOpen size={13} style={{ color: 'var(--warm)' }} />
                  Initial .bib File *
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-soft"
                  style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                  onClick={() => bibInputRef.current?.click()}
                >
                  <Upload size={11} /> {bibFilename !== 'references.bib' ? bibFilename : 'Upload .bib'}
                </button>
              </div>
              <textarea
                className="textarea mono"
                rows={9}
                style={{ fontSize: 11, resize: 'vertical' }}
                placeholder="Upload a .bib file or paste your BibTeX references here..."
                value={bibContent}
                onChange={(e) => setBibContent(e.target.value)}
              />
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                <span>Paper names used in Outline Mode & auto-fetched as Ref PDFs</span>
                <span className="mono">{bibEntryCount} entries</span>
              </div>
              <input
                ref={bibInputRef}
                type="file"
                accept=".bib,text/plain"
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleFileLoad(e.target.files?.[0], 'bib');
                  e.target.value = '';
                }}
              />
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
              {submitting ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
              {submitting ? 'Creating & Parsing Outline...' : 'Create Project & Open Outline'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function ConferenceSettingsModal({
  open,
  onClose,
  project,
  currentConference = '',
  conferenceCorpus = null,
  onUpdated,
  onNotify,
}) {
  const [conference, setConference] = useState(currentConference || '');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [liveCorpus, setLiveCorpus] = useState(conferenceCorpus);

  useEffect(() => {
    if (open) {
      setConference(currentConference || '');
      setLiveCorpus(conferenceCorpus);
      if (currentConference) {
        api
          .getConferenceCorpus(currentConference)
          .then((r) => {
            if (r?.status) setLiveCorpus(r.status);
          })
          .catch(() => {});
      }
    }
  }, [open, currentConference, conferenceCorpus]);

  if (!open) return null;

  const handleSave = async (forceFetch = false) => {
    const clean = conference.trim();
    if (!clean) {
      onNotify?.('Please enter a conference name.', 'error');
      return;
    }
    if (forceFetch) setRefreshing(true);
    else setSaving(true);
    try {
      const res = await api.updateProjectConference(project, clean, forceFetch);
      setLiveCorpus(res.conferenceCorpus);
      onUpdated?.(res.projectMeta, res.conferenceCorpus);
      onNotify?.(
        `Target conference set to "${clean}". Fetching top 10 cited papers (past 3 years) for Outline Mode.`,
        'success'
      );
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setSaving(false);
      setRefreshing(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ width: 600, maxWidth: '94vw', maxHeight: '85vh' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Award size={15} style={{ color: 'var(--accent)' }} />
            <strong>Target Conference Settings</strong>
            <span className="badge mono">{project}</span>
          </div>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label className="field-label">Target Conference</label>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="input"
                placeholder="e.g. NeurIPS, ICML, ICLR, CVPR, ACL..."
                value={conference}
                onChange={(e) => setConference(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving || !conference.trim()}
                onClick={() => handleSave(false)}
              >
                {saving ? <Loader2 size={12} className="spin" /> : 'Save'}
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
            {CONFERENCE_PRESETS.map((c) => (
              <button
                key={c}
                type="button"
                className={`btn btn-sm ${conference.trim().toLowerCase() === c.toLowerCase() ? 'btn-soft' : ''}`}
                style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                onClick={() => setConference(c)}
              >
                {c}
              </button>
            ))}
          </div>

          <div className="info-banner" style={{ fontSize: 11.5 }}>
            <strong>Organize Mode Only:</strong> The top 10 most cited papers from the past 3 years of this conference
            are downloaded, converted to text, and included in AI prompts <strong>only during Outline / Organize Mode</strong>.
            They are never sent during normal Edit Mode.
          </div>

          {/* Corpus status & list */}
          <div className="ref-card" style={{ padding: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <strong style={{ fontSize: 12 }}>
                  Top 10 Cited Papers ({liveCorpus?.conference || conference || 'None'})
                </strong>
                {liveCorpus?.running ? (
                  <span className="badge badge-warning">
                    <Loader2 size={10} className="spin" /> Fetching {liveCorpus.progress?.completed || 0}/
                    {liveCorpus.progress?.total || 10}
                  </span>
                ) : liveCorpus?.ready ? (
                  <span className="badge badge-success">
                    <CheckCircle2 size={10} /> {liveCorpus.paperCount} papers ready ({liveCorpus.pdfConvertedCount} PDFs→txt)
                  </span>
                ) : (
                  <span className="badge">Not fetched yet</span>
                )}
              </div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={refreshing || !conference.trim()}
                onClick={() => handleSave(true)}
              >
                <RefreshCw size={11} className={refreshing ? 'spin' : ''} /> Refresh Top 10
              </button>
            </div>

            {liveCorpus?.papers?.length > 0 ? (
              <div style={{ maxHeight: 210, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 5 }}>
                {liveCorpus.papers.map((p) => (
                  <div
                    key={p.rank}
                    style={{
                      fontSize: 11,
                      padding: '5px 7px',
                      borderRadius: 5,
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <span className="mono" style={{ fontWeight: 700, color: 'var(--accent)', marginRight: 5 }}>
                        #{p.rank}
                      </span>
                      <span style={{ fontWeight: 600 }}>{p.title}</span>
                      <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                        {p.authors} · {p.year} · {p.textSource === 'pdf' ? `PDF→txt (${Math.round((p.charCount || 0) / 1000)}k chars)` : 'Abstract text'}
                      </div>
                    </div>
                    <span className="badge mono" style={{ flexShrink: 0, alignSelf: 'flex-start' }}>
                      {p.citationCount} cites
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                Save a target conference to download & convert its top 10 cited papers from the past 3 years.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
