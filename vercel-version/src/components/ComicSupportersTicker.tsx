import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { cosService } from '../services/cosClient';

type SupportKind = 'translation' | 'typesetting' | 'tech' | 'donation';
type SupporterItem = { id?: string; name: string; kind: SupportKind; order?: number; visible?: boolean };
type TickerEntry = { key: string; name: string; kind: SupportKind | null };
type SupportLoadState = 'loading' | 'ready' | 'error';

const SUPPORT_META: Record<SupportKind, { symbol: string; label: string }> = {
  translation: { symbol: '🌐', label: '汉化' },
  typesetting: { symbol: '✒️', label: '嵌字' },
  tech: { symbol: '⚙️', label: '技术' },
  donation: { symbol: '☕', label: '捐赠' },
};

function isSupportKind(value: unknown): value is SupportKind {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SUPPORT_META, value);
}

function normalizeSupporters(value: unknown): SupporterItem[] {
  if (!Array.isArray(value)) throw new Error('感谢名单格式错误');
  return value
    .filter((item): item is SupporterItem => Boolean(
      item && typeof item === 'object' &&
      typeof (item as SupporterItem).name === 'string' &&
      (item as SupporterItem).name.trim() &&
      isSupportKind((item as SupporterItem).kind) &&
      (item as SupporterItem).visible !== false
    ))
    .sort((a, b) => Number(a.order || 0) - Number(b.order || 0))
    .slice(0, 40);
}

export const ComicSupportersTicker: React.FC = () => {
  const [supporters, setSupporters] = useState<SupporterItem[]>([]);
  const [loadState, setLoadState] = useState<SupportLoadState>('loading');
  const [reloadKey, setReloadKey] = useState(0);
  const [isOpen, setIsOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoadState('loading');
    const url = new URL(cosService.getObjectUrl('supporters.json'), window.location.href);
    url.searchParams.set('v', String(Date.now()));

    fetch(url, { cache: 'no-store', signal: controller.signal })
      .then((response) => response.ok
        ? response.json()
        : response.status === 404
          ? []
          : Promise.reject(new Error('感谢名单暂时无法加载')))
      .then((value: unknown) => {
        if (controller.signal.aborted) return;
        setSupporters(normalizeSupporters(value));
        setLoadState('ready');
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadState('error');
      });

    return () => controller.abort();
  }, [reloadKey]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) dialog.showModal();
    if (!isOpen && dialog.open) dialog.close();
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; };
  }, [isOpen]);

  const tickerEntries = useMemo<TickerEntry[]>(() => supporters.length
    ? supporters.map((item, index) => ({ key: `${item.id || item.name}-${index}`, name: item.name, kind: item.kind }))
    : [{
      key: 'supporters-fallback',
      name: loadState === 'loading'
        ? '感谢名单加载中…'
        : loadState === 'error'
          ? '名单暂时无法加载'
          : '感谢每一位支持漫画站的同好',
      kind: null,
    }], [loadState, supporters]);
  const tickerRows = useMemo(() => {
    const rows: TickerEntry[][] = [];
    for (let index = 0; index < tickerEntries.length; index += 2) {
      rows.push(tickerEntries.slice(index, index + 2));
    }
    return rows;
  }, [tickerEntries]);
  const tickerDuration = `${Math.max(4, tickerRows.length * 1.8)}s`;
  const tickerRunHeight = tickerRows.length * 20;

  const renderTickerRun = (hidden = false) => {
    return (
      <span
        className="comic-supporters-run"
        aria-hidden={hidden || undefined}
        style={{ height: `${tickerRunHeight}px` }}
      >
        {tickerRows.map((row) => (
          <span className="comic-supporters-entry" key={row.map((item) => item.key).join('-')}>
            {row.map((item) => {
              const meta = item.kind ? SUPPORT_META[item.kind] : null;
              return (
                <span className="comic-supporters-person" key={item.key}>
                  {meta && <span aria-hidden="true">{meta.symbol}</span>}
                  <span className="comic-supporters-entry-name">{item.name}</span>
                </span>
              );
            })}
          </span>
        ))}
      </span>
    );
  };

  return (
    <>
      <button
        type="button"
        className="comic-supporters-ticker"
        aria-label="打开感谢名单"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(true)}
      >
        <img
          className="comic-supporters-angel"
          src="/images/supporter-hange-angel.webp"
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
        />
        <span className="comic-supporters-content">
          <span className="comic-supporters-heading">感谢名单</span>
          <span className="comic-supporters-window" aria-hidden="true">
            <span className="comic-supporters-track" style={{ animationDuration: tickerDuration }}>
              {renderTickerRun()}
              {renderTickerRun(true)}
            </span>
          </span>
        </span>
        <img
          className="comic-supporters-angel"
          src="/images/supporter-levi-angel.webp"
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
        />
      </button>

      <dialog
        ref={dialogRef}
        aria-labelledby="comic-supporters-dialog-title"
        className="comic-supporters-dialog"
        onClose={() => setIsOpen(false)}
        onClick={(event) => {
          if (event.target === event.currentTarget) setIsOpen(false);
        }}
      >
        <header className="comic-supporters-dialog-header">
          <h2 id="comic-supporters-dialog-title">感谢以下同好对网站的支持</h2>
          <button
            type="button"
            autoFocus
            aria-label="关闭感谢名单"
            onClick={() => setIsOpen(false)}
            className="comic-supporters-close"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div className="comic-supporters-dialog-content">
          {loadState === 'loading' && <p role="status">名单加载中…</p>}
          {loadState === 'error' && (
            <div className="comic-supporters-message">
              <p role="alert">感谢名单暂时无法加载</p>
              <button type="button" onClick={() => setReloadKey((value) => value + 1)} className="comic-supporters-retry">
                重试
              </button>
            </div>
          )}
          {loadState === 'ready' && supporters.length === 0 && <p>感谢每一位支持漫画站的同好。</p>}
          {loadState === 'ready' && supporters.length > 0 && (
            <ul className="comic-supporters-list">
              {supporters.map((supporter, index) => {
                const meta = SUPPORT_META[supporter.kind];
                return (
                  <li key={`${supporter.id || supporter.name}-${index}`}>
                    <span className="comic-supporters-name">
                      <span aria-hidden="true" title={meta.label}>{meta.symbol}</span>
                      <span>{supporter.name}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </dialog>
    </>
  );
};
