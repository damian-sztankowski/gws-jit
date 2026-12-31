import { useState, useEffect } from 'react';
import { Loader2, Search, Copy, Check } from 'lucide-react';
import { getAuthHeaders } from '../api.ts';

type DocTrack = 'architecture' | 'manual' | 'readme';

interface TocSection {
  id: string;
  index: string;
  title: string;
  lines: string[];
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function CodeFrame({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="code-frame">
      <div className="code-frame-bar">
        <span className="code-frame-lang">{language || 'TEXT'}</span>
        <button type="button" className="code-copy-btn" onClick={handleCopy}>
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? 'COPIED' : 'COPY'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function SystemTopologyDiagram() {
  return (
    <div className="arch-blueprint" style={{ margin: '0.5rem 0 1.25rem' }}>
      <div className="arch-blueprint-head">
        <span>System topology</span>
        <span className="text-mono text-muted" style={{ fontSize: '0.72rem' }}>
          IAP · Cloud Run · Keyless DWD
        </span>
      </div>

      <svg
        viewBox="0 0 820 226"
        width="100%"
        style={{ minWidth: '640px', display: 'block' }}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
        aria-label="GWS JIT System Topology"
      >
        <defs>
          <marker
            id="arrowNeutral"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--svg-line)" />
          </marker>
          <marker
            id="arrowStrong"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--svg-stroke-strong)" />
          </marker>
        </defs>

        {/* Operator */}
        <rect x="12" y="76" width="138" height="72" rx="8" fill="var(--svg-bg)" stroke="var(--svg-stroke)" />
        <text x="26" y="98" fill="var(--svg-muted)" fontFamily="JetBrains Mono, monospace" fontSize="10">
          CLIENT
        </text>
        <text x="26" y="118" fill="var(--svg-text)" fontFamily="Inter, sans-serif" fontSize="13" fontWeight="600">
          Browser UI
        </text>
        <text x="26" y="135" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="11">
          HTTPS + SSE
        </text>

        <line x1="150" y1="112" x2="190" y2="112" stroke="var(--svg-line)" strokeWidth="1.25" markerEnd="url(#arrowNeutral)" />

        {/* Edge */}
        <rect x="194" y="64" width="162" height="96" rx="8" fill="var(--svg-bg)" stroke="var(--svg-stroke)" />
        <text x="208" y="86" fill="var(--svg-muted)" fontFamily="JetBrains Mono, monospace" fontSize="10">
          EDGE
        </text>
        <text x="208" y="106" fill="var(--svg-text)" fontFamily="Inter, sans-serif" fontSize="13" fontWeight="600">
          Cloud Armor + IAP
        </text>
        <text x="208" y="124" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="11">
          WAF &amp; Workspace SSO
        </text>
        <text x="208" y="144" fill="var(--svg-muted)" fontFamily="JetBrains Mono, monospace" fontSize="10">
          x-goog-iap-jwt
        </text>

        <line x1="356" y1="112" x2="398" y2="112" stroke="var(--svg-stroke-strong)" strokeWidth="1.35" markerEnd="url(#arrowStrong)" />

        {/* Engine */}
        <rect x="402" y="48" width="178" height="128" rx="8" fill="var(--svg-subtle)" stroke="var(--svg-stroke-strong)" strokeWidth="1.25" />
        <circle cx="418" cy="67" r="3.5" fill="var(--green-dot)" />
        <text x="428" y="71" fill="var(--svg-muted)" fontFamily="JetBrains Mono, monospace" fontSize="10">
          CLOUD RUN
        </text>
        <text x="416" y="96" fill="var(--svg-text)" fontFamily="Inter, sans-serif" fontSize="13.5" fontWeight="600">
          GWS JIT Server
        </text>
        <text x="416" y="114" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="11">
          JIT · Scheduled PAM
        </text>
        <text x="416" y="131" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="11">
          Orphan Attestation
        </text>
        <text x="416" y="154" fill="var(--svg-muted)" fontFamily="JetBrains Mono, monospace" fontSize="10">
          /api/* · /cron/*
        </text>

        <path d="M 580 78 L 614 78 L 614 42 L 636 42" stroke="var(--svg-line)" strokeWidth="1.25" markerEnd="url(#arrowNeutral)" />
        <line x1="580" y1="112" x2="636" y2="112" stroke="var(--svg-stroke-strong)" strokeWidth="1.35" markerEnd="url(#arrowStrong)" />
        <path d="M 580 146 L 614 146 L 614 184 L 636 184" stroke="var(--svg-line)" strokeWidth="1.25" strokeDasharray="3 3" markerEnd="url(#arrowNeutral)" />

        {/* Firestore */}
        <rect x="640" y="14" width="168" height="56" rx="8" fill="var(--svg-bg)" stroke="var(--svg-stroke)" />
        <text x="652" y="34" fill="var(--svg-muted)" fontFamily="JetBrains Mono, monospace" fontSize="9.5">
          STATE &amp; LOGS
        </text>
        <text x="652" y="53" fill="var(--svg-text)" fontFamily="Inter, sans-serif" fontSize="12.5" fontWeight="600">
          Cloud Firestore
        </text>

        {/* Workspace Directory */}
        <rect x="640" y="82" width="168" height="60" rx="8" fill="var(--svg-bg)" stroke="var(--green-border)" />
        <text x="652" y="101" fill="var(--green-fg)" fontFamily="JetBrains Mono, monospace" fontSize="9.5">
          KEYLESS DWD
        </text>
        <text x="652" y="119" fill="var(--svg-text)" fontFamily="Inter, sans-serif" fontSize="12.5" fontWeight="600">
          Workspace Directory
        </text>
        <text x="652" y="134" fill="var(--svg-muted)" fontFamily="JetBrains Mono, monospace" fontSize="9.5">
          groups + users.readonly
        </text>

        {/* Webhooks */}
        <rect x="640" y="156" width="168" height="56" rx="8" fill="var(--svg-bg)" stroke="var(--svg-stroke)" />
        <text x="652" y="176" fill="var(--svg-muted)" fontFamily="JetBrains Mono, monospace" fontSize="9.5">
          HTTPS ALERTS
        </text>
        <text x="652" y="195" fill="var(--svg-text)" fontFamily="Inter, sans-serif" fontSize="12.5" fontWeight="600">
          Chat / SIEM Webhooks
        </text>
      </svg>
    </div>
  );
}

function LeaseLifecycleDiagram() {
  return (
    <div className="arch-blueprint">
      <div className="arch-blueprint-head">
        <span>Lease lifecycle</span>
        <span className="text-mono text-muted" style={{ fontSize: '0.72rem' }}>
          Atomic transitions &amp; auto-expiry
        </span>
      </div>

      <svg
        viewBox="0 0 820 148"
        width="100%"
        style={{ minWidth: '640px', display: 'block' }}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
        aria-label="Lease Lifecycle State Machine"
      >
        <defs>
          <marker
            id="arrowStateNeutral"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--svg-line)" />
          </marker>
          <marker
            id="arrowStateStrong"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--svg-stroke-strong)" />
          </marker>
          <marker
            id="arrowStateRed"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--red-dot)" />
          </marker>
        </defs>

        <rect x="14" y="24" width="142" height="46" rx="6" fill="var(--svg-bg)" stroke="var(--svg-stroke)" />
        <text x="85" y="44" textAnchor="middle" fill="var(--svg-text)" fontFamily="JetBrains Mono, monospace" fontSize="11" fontWeight="600">
          PENDING
        </text>
        <text x="85" y="60" textAnchor="middle" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="10.5">
          Allowlist + ABAC
        </text>

        <line x1="156" y1="47" x2="210" y2="47" stroke="var(--svg-line)" strokeWidth="1.25" markerEnd="url(#arrowStateNeutral)" />

        <rect x="214" y="24" width="162" height="46" rx="6" fill="var(--svg-bg)" stroke="var(--blue-border)" />
        <text x="295" y="44" textAnchor="middle" fill="var(--blue-fg)" fontFamily="JetBrains Mono, monospace" fontSize="11" fontWeight="600">
          QUORUM / SCHEDULED
        </text>
        <text x="295" y="60" textAnchor="middle" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="10.5">
          Peer sign-off + window
        </text>

        <line x1="376" y1="47" x2="434" y2="47" stroke="var(--svg-stroke-strong)" strokeWidth="1.35" markerEnd="url(#arrowStateStrong)" />

        <rect x="438" y="20" width="166" height="54" rx="6" fill="var(--svg-bg)" stroke="var(--green-border)" />
        <text x="521" y="42" textAnchor="middle" fill="var(--green-fg)" fontFamily="JetBrains Mono, monospace" fontSize="11.5" fontWeight="600">
          ACTIVE
        </text>
        <text x="521" y="60" textAnchor="middle" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="10.5">
          Pre-check + +30m extend
        </text>

        <line x1="604" y1="47" x2="658" y2="47" stroke="var(--svg-line)" strokeWidth="1.25" markerEnd="url(#arrowStateNeutral)" />

        <rect x="662" y="24" width="144" height="46" rx="6" fill="var(--svg-bg)" stroke="var(--svg-stroke)" />
        <text x="734" y="44" textAnchor="middle" fill="var(--svg-text)" fontFamily="JetBrains Mono, monospace" fontSize="11" fontWeight="600">
          EXPIRED / REVOKED
        </text>
        <text x="734" y="60" textAnchor="middle" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="10.5">
          Member removed
        </text>

        <rect x="214" y="92" width="162" height="42" rx="6" fill="var(--svg-bg)" stroke="var(--red-border)" />
        <text x="295" y="111" textAnchor="middle" fill="var(--red-fg)" fontFamily="JetBrains Mono, monospace" fontSize="10.5" fontWeight="600">
          BREAK-GLASS (30M)
        </text>
        <text x="295" y="126" textAnchor="middle" fill="var(--svg-muted)" fontFamily="Inter, sans-serif" fontSize="10">
          oncall + ticket required
        </text>

        <path d="M 376 112 L 521 112 L 521 76" stroke="var(--red-dot)" strokeWidth="1.25" strokeDasharray="4 3" markerEnd="url(#arrowStateRed)" />
      </svg>
    </div>
  );
}

export default function Documentation() {
  const [track, setTrack] = useState<DocTrack>('architecture');
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [activeAnchor, setActiveAnchor] = useState<string>('');

  useEffect(() => {
    if (track === 'architecture') return;

    const fetchDocs = async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/docs?type=${track}`, {
          headers: getAuthHeaders()
        });
        if (res.ok) {
          const data = await res.json();
          setContent(data.content);
        } else {
          setContent('Failed to load documentation.');
        }
      } catch {
        setContent('Error communicating with server to fetch documentation.');
      } finally {
        setLoading(false);
      }
    };
    fetchDocs();
  }, [track]);

  const parseInline = (text: string) => {
    const regex = /(\*\*.*?\*\*|`.*?`|\[.*?\]\(.*?\)|\*[^*\s][^*]*?\*)/g;
    const tokens = text.split(regex);

    return tokens.map((token, i) => {
      if (token.startsWith('**') && token.endsWith('**')) {
        return (
          <strong key={i} style={{ color: 'var(--ink-950)', fontWeight: 600 }}>
            {token.slice(2, -2)}
          </strong>
        );
      }
      if (token.startsWith('`') && token.endsWith('`')) {
        return (
          <code key={i} className="prose-inline-code">
            {token.slice(1, -1)}
          </code>
        );
      }
      if (token.startsWith('[') && token.includes('](') && token.endsWith(')')) {
        const midIdx = token.indexOf('](');
        const linkText = token.slice(1, midIdx);
        const url = token.slice(midIdx + 2, -1).trim();
        const lowerUrl = url.toLowerCase();
        const isMalicious =
          lowerUrl.startsWith('javascript:') ||
          lowerUrl.startsWith('data:') ||
          lowerUrl.startsWith('vbscript:');
        const safeUrl = isMalicious ? '#' : url;
        return (
          <a
            key={i}
            href={safeUrl}
            target={safeUrl.startsWith('http') ? '_blank' : undefined}
            rel="noopener noreferrer"
          >
            {linkText}
          </a>
        );
      }
      if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
        return <em key={i}>{token.slice(1, -1)}</em>;
      }
      return token;
    });
  };

  const renderLines = (lines: string[], keyPrefix: string) => {
    const elements: JSX.Element[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      // Fenced Code Block
      if (trimmed.startsWith('```')) {
        const lang = trimmed.slice(3).trim().toLowerCase();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          codeLines.push(lines[i]);
          i++;
        }
        if (lang === 'mermaid') {
          elements.push(<SystemTopologyDiagram key={`${keyPrefix}-mermaid-${i}`} />);
        } else {
          elements.push(
            <CodeFrame
              key={`${keyPrefix}-code-${i}`}
              language={lang || 'shell'}
              code={codeLines.join('\n')}
            />
          );
        }
        i++;
        continue;
      }

      // GFM Pipe Table
      if (
        trimmed.startsWith('|') &&
        i + 1 < lines.length &&
        /^\|\s*[:\-| ]+\|\s*$/.test(lines[i + 1].trim())
      ) {
        const parseCells = (rowStr: string) =>
          rowStr
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim());

        const headers = parseCells(lines[i]);
        i += 2; // Skip header & alignment row
        const bodyRows: string[][] = [];

        while (i < lines.length && lines[i].trim().startsWith('|')) {
          bodyRows.push(parseCells(lines[i]));
          i++;
        }

        elements.push(
          <div key={`${keyPrefix}-tbl-${i}`} className="prose-table-card">
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    {headers.map((h, hIdx) => (
                      <th key={hIdx} scope="col">{parseInline(h)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {bodyRows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {headers.map((_, cIdx) => (
                        <td key={cIdx}>{parseInline(row[cIdx] || '')}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
        continue;
      }

      // Blockquote / Callout
      if (trimmed.startsWith('>')) {
        const blockquoteLines: string[] = [];
        let tone: 'default' | 'warn' | 'danger' = 'default';
        let label = 'NOTE';

        while (i < lines.length && lines[i].trim().startsWith('>')) {
          let raw = lines[i].trim().slice(1).trim();
          if (raw.startsWith('[!WARNING]')) {
            tone = 'warn';
            label = 'WARNING';
            raw = raw.slice(10).trim();
          } else if (raw.startsWith('[!CAUTION]')) {
            tone = 'danger';
            label = 'CRITICAL SECURITY';
            raw = raw.slice(10).trim();
          } else if (raw.startsWith('[!IMPORTANT]')) {
            tone = 'warn';
            label = 'SECURITY REQUIREMENT';
            raw = raw.slice(12).trim();
          } else if (raw.startsWith('[!TIP]')) {
            label = 'BEST PRACTICE';
            raw = raw.slice(6).trim();
          } else if (raw.startsWith('[!NOTE]')) {
            label = 'NOTE';
            raw = raw.slice(7).trim();
          }
          if (raw || blockquoteLines.length > 0) {
            blockquoteLines.push(raw);
          }
          i++;
        }

        const cls =
          tone === 'danger'
            ? 'docs-callout docs-callout--danger'
            : tone === 'warn'
              ? 'docs-callout docs-callout--warn'
              : 'docs-callout';

        elements.push(
          <div key={`${keyPrefix}-bq-${i}`} className={cls}>
            <span className="docs-callout-label">{label}</span>
            {blockquoteLines.map((lineContent, idx) => (
              <div key={idx}>{parseInline(lineContent)}</div>
            ))}
          </div>
        );
        continue;
      }

      // Unordered List (supports nested indented sub-bullets)
      if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
        const items: { text: string; subItems: string[] }[] = [];
        while (i < lines.length) {
          const rawLine = lines[i];
          const t = rawLine.trim();
          const indent = rawLine.search(/\S/);
          if (indent >= 2 && (t.startsWith('- ') || t.startsWith('* ')) && items.length > 0) {
            items[items.length - 1].subItems.push(t.slice(2));
            i++;
          } else if (t.startsWith('- ') || t.startsWith('* ')) {
            items.push({ text: t.slice(2), subItems: [] });
            i++;
          } else {
            break;
          }
        }
        elements.push(
          <ul key={`${keyPrefix}-ul-${i}`}>
            {items.map((item, idx) => (
              <li key={idx}>
                {parseInline(item.text)}
                {item.subItems.length > 0 && (
                  <ul>
                    {item.subItems.map((sub, sIdx) => (
                      <li key={sIdx}>{parseInline(sub)}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        );
        continue;
      }

      // Ordered List (`1. `, `2. `)
      if (/^\d+\.\s+/.test(trimmed)) {
        const items: { text: string; subItems: string[] }[] = [];
        while (i < lines.length) {
          const rawLine = lines[i];
          const t = rawLine.trim();
          const indent = rawLine.search(/\S/);
          if (indent >= 2 && (t.startsWith('- ') || t.startsWith('* ')) && items.length > 0) {
            items[items.length - 1].subItems.push(t.slice(2));
            i++;
          } else if (/^\d+\.\s+/.test(t)) {
            items.push({ text: t.replace(/^\d+\.\s+/, ''), subItems: [] });
            i++;
          } else {
            break;
          }
        }
        elements.push(
          <ol key={`${keyPrefix}-ol-${i}`}>
            {items.map((item, idx) => (
              <li key={idx}>
                {parseInline(item.text)}
                {item.subItems.length > 0 && (
                  <ul>
                    {item.subItems.map((sub, sIdx) => (
                      <li key={sIdx}>{parseInline(sub)}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        );
        continue;
      }

      if (trimmed.startsWith('# ')) {
        elements.push(<h1 key={`${keyPrefix}-h1-${i}`}>{trimmed.slice(2)}</h1>);
      } else if (trimmed.startsWith('### ')) {
        elements.push(<h3 key={`${keyPrefix}-h3-${i}`}>{trimmed.slice(4)}</h3>);
      } else if (trimmed.startsWith('#### ')) {
        elements.push(<h4 key={`${keyPrefix}-h4-${i}`}>{trimmed.slice(5)}</h4>);
      } else if (trimmed === '---') {
        // Section dividers handled structurally via prose-h2
      } else if (trimmed !== '') {
        elements.push(<p key={`${keyPrefix}-p-${i}`}>{parseInline(line)}</p>);
      }
      i++;
    }

    return elements;
  };

  // Split markdown into intro + indexed ## sections (ignoring headings inside fenced code blocks)
  const buildSections = (md: string): { introLines: string[]; sections: TocSection[] } => {
    const allLines = md.split('\n');
    const introLines: string[] = [];
    const rawSections: { title: string; lines: string[] }[] = [];
    let current: { title: string; lines: string[] } | null = null;
    let inCodeFence = false;

    for (const line of allLines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('```')) {
        inCodeFence = !inCodeFence;
      }
      if (!inCodeFence && trimmed.startsWith('## ')) {
        const title = trimmed.slice(3).trim();
        current = { title, lines: [] };
        rawSections.push(current);
      } else if (current) {
        current.lines.push(line);
      } else {
        introLines.push(line);
      }
    }

    const filteredRaw = rawSections.filter(
      (s) => s.title.toLowerCase() !== 'table of contents'
    );

    const sections: TocSection[] = filteredRaw.map((s, idx) => ({
      id: `doc-sec-${slugify(s.title)}-${idx}`,
      index: String(idx + 1).padStart(2, '0'),
      title: s.title,
      lines: s.lines
    }));

    return { introLines, sections };
  };

  const { introLines, sections } = buildSections(content);
  const queryLower = searchQuery.trim().toLowerCase();
  const visibleSections = queryLower
    ? sections.filter(
        (s) =>
          s.title.toLowerCase().includes(queryLower) ||
          s.lines.some((l) => l.toLowerCase().includes(queryLower))
      )
    : sections;

  const scrollToSection = (id: string) => {
    setActiveAnchor(id);
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <div className="docs-hub">
      {/* Top Track Switcher & Search Bar */}
      <div className="docs-toolbar">
        <div className="segmented" role="tablist" aria-label="Documentation track">
          <button
            type="button"
            role="tab"
            aria-selected={track === 'architecture'}
            className={`segmented-btn ${track === 'architecture' ? 'active' : ''}`}
            onClick={() => {
              setTrack('architecture');
              setSearchQuery('');
            }}
          >
            Architecture & Security
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={track === 'manual'}
            className={`segmented-btn ${track === 'manual' ? 'active' : ''}`}
            onClick={() => {
              setTrack('manual');
              setActiveAnchor('');
            }}
          >
            Operator Manual
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={track === 'readme'}
            className={`segmented-btn ${track === 'readme' ? 'active' : ''}`}
            onClick={() => {
              setTrack('readme');
              setActiveAnchor('');
            }}
          >
            Cloud Deployment
          </button>
        </div>

        {track !== 'architecture' && (
          <div className="input-wrap" style={{ maxWidth: '300px' }}>
            <Search size={15} className="input-icon" />
            <input
              type="text"
              className="input input--with-icon"
              placeholder="Filter sections or commands..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        )}
      </div>

      {/* TRACK 1: ARCHITECTURE & SECURITY OVERVIEW */}
      {track === 'architecture' ? (
        <div className="stack-lg">
          <SystemTopologyDiagram />
          <LeaseLifecycleDiagram />

          <section className="surface-card">
            <div className="card-header">
              <div>
                <h3 className="card-title">Security controls and quick start</h3>
                <p className="card-subtitle">
                  How identity verification, keyless delegation, scheduled PAM, and orphan attestation work together
                </p>
              </div>
            </div>
            <div className="card-body">
              <div className="prose">
                <h3>Identity and sessions</h3>
                <p>
                  Production deployments verify Google Cloud IAP ES256 JWTs against audience bounds. Local evaluation uses PBKDF2-SHA512 (210k iterations) with SHA-256 hashed session tokens and immediate revocation when a role or password changes.
                </p>

                <h3>Keyless Workload Identity delegation</h3>
                <p>
                  Domain-Wide Delegation assertions are signed via the GCP IAM Credentials API (<code>signJwt</code>) with zero static JSON keys, caching short-lived OAuth2 tokens and delegating only a custom Group-Operator role.
                </p>

                <h3>Scheduled PAM and orphan attestation</h3>
                <p>
                  Cloud Scheduler triggers <code>/api/internal/cron/pam-tick</code> every minute to activate due scheduled windows and revoke expired leases, and <code>/api/internal/cron/attest</code> on a recurring schedule to flag standing, suspended, or stale accounts and enforce SLA policies.
                </p>

                <h3>Quick start commands</h3>
              </div>
              <CodeFrame
                language="bash"
                code={`# Local sandbox mode (Frontend: :3000, API: :3001)
npm install && npm run dev

# Validate standardized Compliance Governance Packs
npm run pam-pack -- validate governance-pack/presets/soc2-type2.pack.json governance-pack/presets/iso27001.pack.json governance-pack/presets/dora-nis2.pack.json

# Declarative GCP provisioning (Cloud Run + Firestore + Cloud Armor + Cloud Scheduler)
terraform init && terraform apply -var-file="terraform.tfvars"`}
              />
            </div>
          </section>
        </div>
      ) : loading ? (
        <div className="empty-state">
          <Loader2 size={16} className="spin" />
          <span>Loading documentation...</span>
        </div>
      ) : (
        /* TRACK 2 & 3: MARKDOWN + STICKY OUTLINE RAIL */
        <div className="docs-grid">
          <article className="docs-article prose">
            {!queryLower && introLines.length > 0 && renderLines(introLines, 'intro')}

            {visibleSections.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state-title">No matching sections</div>
                <span>No documentation sections matched "{searchQuery}".</span>
              </div>
            ) : (
              visibleSections.map((sec) => (
                <section key={sec.id} style={{ marginBottom: '1.75rem' }}>
                  <h2 id={sec.id} className="prose-h2">
                    {sec.title}
                  </h2>
                  {renderLines(sec.lines, sec.id)}
                </section>
              ))
            )}
          </article>

          {visibleSections.length > 0 && (
            <aside className="docs-toc" aria-label="On this page">
              <div className="docs-toc-title">On this page</div>
              {visibleSections.map((sec) => (
                <button
                  key={sec.id}
                  type="button"
                  className={`docs-toc-link ${
                    (activeAnchor || visibleSections[0]?.id) === sec.id ? 'active' : ''
                  }`}
                  onClick={() => scrollToSection(sec.id)}
                >
                  {sec.title}
                </button>
              ))}
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
