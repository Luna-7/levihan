import React, { useCallback, useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpDown, ArrowUpRight, Bell, Calendar, Heart, MessageCircle, Search, X } from 'lucide-react';
import {
  DOUJIN_ARCHIVE_DATA,
} from '../data/doujinArchiveData';
import { DoujinBookItem, GroupNovel } from '../types/doujinArchive';
import { CollectionFooterNavigation, CollectionNavigationBar, getCollectionBooks } from './CollectionNavigation';
import { ComicReaderHeader } from './ComicReaderHeader';
import type { GoodsItem } from '../types';
import { soundManager } from '../utils/audio';
import { cosService } from '../services/cosClient';
import { NovelModule } from './NovelModule';
import LazyComicPage from './LazyComicPage';
// SecureComicReader 静态引入会把 pdfjs-dist + crypto-js（合计约 570 KB）拖进主包：
// 每个访客都白下载一遍，还会顶破 Workbox 的 2 MiB 预缓存上限导致构建失败。
// 它只在打开「含有敏感元素」的漫画本时才用得到，所以按需加载。
//
// 构建时切除：宣发主站（VITE_COMIC_ENABLED=false）不含漫画本，也就用不到加密阅读器，
// 这里把 lazy import 换成 null，让 rollup 物理上不把 pdfjs-dist / crypto-js 打进主站产物。
const loadSecureComicReader = import.meta.env.VITE_COMIC_ENABLED === 'false'
  ? null
  : () => import('./SecureComicReader');
const SecureComicReader = loadSecureComicReader
  ? React.lazy(loadSecureComicReader)
  : null;
import { SecureComicLoadingDialog } from './SecureComicLoadingDialog';
import { AuthorWithLink } from '../utils/authorLink';
import { MangaCommentSection } from './MangaCommentSection';
import { loadComicCommentCounts } from '../services/comicComments';
import { useAppShellStore } from '../stores/appShellStore';
import { useSwipeBackGesture } from '../hooks/useSwipeBackGesture';
import { ADMIN_UPLOAD_ENDPOINT, fetchBackend } from '../utils/cloudbaseEndpoint';
import { getAccessToken } from '../utils/cloudbaseToken';
import { useAuthStore } from '../stores/authStore';
import { webPushPermission, enableWebPush } from '../utils/webPush';
import { TeaPartyInteractiveZipline } from './TeaPartyInteractiveZipline';
import { ComicMusicPlayer, isComicMusicFile, prepareComicMusic, stopComicMusic } from './ComicMusicPlayer';
import { CardPatternOverlay } from './CardPatternOverlay';
import { ComicSupportersTicker } from './ComicSupportersTicker';

interface Props {
  onShowToast: (msg: string) => void;
  /**
   * 站点模式：
   * - 'main'（默认）：宣发主站，只显示「小说本（合订本）+ 插画集」，不显示漫画本；
   * - 'comic'：私有漫画站，只显示「漫画本」，不显示小说本/插画集。
   * 二者共用同一份组件与数据，但按模式过滤分类，保证主站零漫画、漫画站零合订本。
   */
  mode?: 'main' | 'comic';
}

type ArtworkLikeItem = { id: string; likes: number; liked: boolean };
type ComicReaderHistoryState = { comicReader?: boolean; comicBookId?: string; [key: string]: unknown };
const normalizeEnglishTitleInitial = (title: string) => title.replace(/\b([a-z])/gi, (letter) => letter.toUpperCase());
const normalizeBookTitles = (items: DoujinBookItem[]) => items.map((book) => ({
  ...book,
  titleZh: normalizeEnglishTitleInitial(book.titleZh || ''),
  titleJp: normalizeEnglishTitleInitial(book.titleJp || ''),
}));
const getDisplayBookTags = (book: DoujinBookItem) => {
  const tags = book.tags || [];
  if (!book.collectionId) return tags;
  return ['合集', ...tags.filter((tag) => tag !== '合集')];
};

type ComicAnnouncement = {
  id: string;
  title: string;
  tag: string;
  author: string;
  time?: string;
  description?: string;
  image?: string;
  link?: string;
};

const COMIC_ANNOUNCEMENT_HANGE_LINES = [
  '很好喝的茶呢～',
  '细则读完啦？真乖。',
  '茶要凉了，快去逛展吧',
  '展品都很可爱的哦',
  '下次再来陪我喝茶呀',
];

async function callArtworkApi(payload: Record<string, unknown>, token?: string | null) {
  const headers: Record<string, string> = { 'Content-Type': 'text/plain;charset=UTF-8' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetchBackend(ADMIN_UPLOAD_ENDPOINT, {
    method: 'POST', headers, body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; items?: ArtworkLikeItem[]; likes?: number; liked?: boolean; books?: DoujinBookItem[] };
  if (!response.ok || !data.ok) throw new Error(data.error || '点赞操作失败，请稍后重试');
  return data;
}

export const DoujinshiArchive: React.FC<Props> = ({ onShowToast, mode = 'main' }) => {
  const PAGE_SIZE = 24;
  // 归档数据状态（优先加载远端 COS archive.json，兜底使用本地 Excel 录入数据）
  const [books, setBooks] = useState<DoujinBookItem[]>(() => normalizeBookTitles(DOUJIN_ARCHIVE_DATA));
  const [isLoadingArchive, setIsLoadingArchive] = useState<boolean>(false);
  const [comicAnnouncements, setComicAnnouncements] = useState<ComicAnnouncement[]>([]);
  const [comicAnnouncementGoods, setComicAnnouncementGoods] = useState<GoodsItem[]>([]);
  const [comicAnnouncementPairStart, setComicAnnouncementPairStart] = useState(0);
  const [comicAnnouncementState, setComicAnnouncementState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [comicAnnouncementReload, setComicAnnouncementReload] = useState(0);
  const [selectedComicAnnouncement, setSelectedComicAnnouncement] = useState<ComicAnnouncement | null>(null);
  const [commentBook, setCommentBook] = useState<DoujinBookItem | null>(null);
  const commentDialogRef = useRef<HTMLDivElement | null>(null);
  const commentCloseButtonRef = useRef<HTMLButtonElement | null>(null);
  const commentDialogTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [expandedComicAnnouncementImage, setExpandedComicAnnouncementImage] = useState('');
  const comicAnnouncementHangeLine = useMemo(
    () => COMIC_ANNOUNCEMENT_HANGE_LINES[Math.floor(Math.random() * COMIC_ANNOUNCEMENT_HANGE_LINES.length)],
    [selectedComicAnnouncement]
  );
  const [comicCommentCounts, setComicCommentCounts] = useState<Record<string, number>>({});
  const commentPreviewMode = import.meta.env.DEV
    && typeof window !== 'undefined'
    && new URLSearchParams(window.location.search).get('previewComments') === '1';
  const refreshComicCommentCounts = useCallback(() => {
    void loadComicCommentCounts()
      .then(setComicCommentCounts)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (mode !== 'comic') {
      setComicCommentCounts({});
      return undefined;
    }
    const controller = new AbortController();
    loadComicCommentCounts(controller.signal)
      .then((counts) => setComicCommentCounts(counts))
      .catch(() => {
        if (!controller.signal.aborted) setComicCommentCounts({});
      });
    return () => controller.abort();
  }, [mode]);

  // 搜索与多维筛选
  const [searchQuery, setSearchQuery] = useState<string>('');
  // 站点模式决定「漫画本」是否可见：
  // - comic 模式（私有漫画站）：恒可见，且不再依赖主站登录态；
  // - main 模式（宣发主站）：恒不可见（漫画本已迁走）。
  const isMangaVisible = mode === 'comic';
  const profile = useAuthStore((state) => state.profile);
  const [selectedCategory, setSelectedCategory] = useState<string>(() =>
    isMangaVisible ? '漫画本' : '小说本'
  );
  const [selectedTag, setSelectedTag] = useState<string>('全部');
  const [selectedAuthor, setSelectedAuthor] = useState<string>('全部');
  // 漫画站支持按新旧、页数和评论数排序。
  const [sortBy, setSortBy] = useState<'pages' | 'new' | 'comments'>('new');
  const [sortReversed, setSortReversed] = useState(false);
  const wasMangaVisible = useRef(isMangaVisible);

  // 当前正在无缝长图阅读的书籍
  const [readingBook, setReadingBook] = useState<DoujinBookItem | null>(null);
  const [notificationPermission, setNotificationPermission] = useState(webPushPermission);
  const [pushRegistered, setPushRegistered] = useState(false);
  const [isEnablingNotifications, setIsEnablingNotifications] = useState(false);
  useEffect(() => {
    if (mode !== 'comic' || webPushPermission() !== 'granted') return;
    void enableWebPush().then((permission) => {
      setNotificationPermission(permission);
      setPushRegistered(permission === 'granted');
    }).catch(() => setPushRegistered(false));
  }, [mode]);
  const archiveScrollYRef = useRef(0);
  const readerHistoryActiveRef = useRef(Boolean((window.history.state as { comicReader?: boolean } | null)?.comicReader));
  const pageDetectionBookIdRef = useRef('');
  // 加密归档本子：走独立的伪装阅读器，普通长图画廊状态完全不受影响
  const [secureBook, setSecureBook] = useState<DoujinBookItem | null>(null);
  const activeCollectionBooks = useMemo(
    () => getCollectionBooks(books, readingBook || secureBook),
    [books, readingBook, secureBook],
  );

  // 动态探测与检测到的内页总数
  const [detectedPages, setDetectedPages] = useState<number | null>(null);
  const [isDetectingPages, setIsDetectingPages] = useState<boolean>(false);

  // 封面加载失败状态
  const [failedCovers, setFailedCovers] = useState<Set<string>>(new Set());
  const [artworkLikes, setArtworkLikes] = useState<Record<string, ArtworkLikeItem>>({});
  const [pendingArtworkLikes, setPendingArtworkLikes] = useState<Set<string>>(new Set());
  const [pendingArtworkDeletes, setPendingArtworkDeletes] = useState<Set<string>>(new Set());

  // 当前打开分享卡片的本子（普通本与加密解析本共用）。
  const deepLinkHandledRef = useRef(false);
  const autoOpenedSharedBookRef = useRef(false);
  const [sharedBookId, setSharedBookId] = useState('');
  const shouldAutoOpenSharedBook = new URLSearchParams(window.location.search).get('open') === '1';
  const [linkedBookId, setLinkedBookId] = useState('');
  const [visibleBookCount, setVisibleBookCount] = useState(PAGE_SIZE);
  const [loadMoreElement, setLoadMoreElement] = useState<HTMLDivElement | null>(null);

  // 在线小说索引（novels.json，含合订本与同好来稿）；SWR 预载，若有本地/内存缓存则首屏瞬出
  const [novels, setNovels] = useState<GroupNovel[]>(() => cosService.getCachedNovelList());
  const [isNovelsLoading, setIsNovelsLoading] = useState<boolean>(() => !cosService.hasCachedNovelList());
  const [requestedNovel, setRequestedNovel] = useState<GroupNovel | null>(null);

  // 统计所有标签（动态汇总当前数据中的所有标签）
  const allCategories = isMangaVisible ? ['漫画本'] : ['小说本', '插画集'];
  const categoryBooks = books.filter((book) => (book.category || '漫画本') === selectedCategory);
  const dynamicTags = Array.from(new Set(categoryBooks.flatMap((book) => getDisplayBookTags(book))));
  const allTags = ['全部', ...dynamicTags];

  // 统计所有作者（动态汇总当前分类下的 circle，去重并按作品数降序）
  const dynamicAuthors = Array.from(
    categoryBooks
      .reduce((acc, b) => {
        const name = (b.circle || '未知').trim();
        acc.set(name, (acc.get(name) || 0) + 1);
        return acc;
      }, new Map<string, number>())
      .entries()
  )
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);
  const allAuthors = ['全部', ...dynamicAuthors];

  useEffect(() => {
    if (isMangaVisible && !wasMangaVisible.current) {
      setSelectedCategory('漫画本');
    } else if (!isMangaVisible) {
      stopComicMusic();
      if (selectedCategory === '漫画本') setSelectedCategory('小说本');
      setReadingBook((book) => (book?.category || '漫画本') === '漫画本' ? null : book);
      setSecureBook((book) => (book?.category || '漫画本') === '漫画本' ? null : book);
    }
    wasMangaVisible.current = isMangaVisible;
  }, [isMangaVisible, selectedCategory]);

  // 组件挂载时自动尝试同步 COS 远端归档（在线小说索引并行加载，失败静默降级）
  useEffect(() => {
    void handleRefreshArchive(false).then((archiveBooks) => {
      if (mode !== 'comic' || deepLinkHandledRef.current) return;
      const bookId = new URLSearchParams(window.location.search).get('book');
      if (!bookId) return;
      const linkedBook = archiveBooks.find((book) => book.id === bookId);
      if (!linkedBook) return;
      deepLinkHandledRef.current = true;
      if (shouldAutoOpenSharedBook) setSharedBookId(linkedBook.id);
      else setLinkedBookId(linkedBook.id);
    });
    cosService.loadNovelList().then((data) => {
      setNovels(data);
      setIsNovelsLoading(false);
    }).catch(() => {
      setIsNovelsLoading(false);
    });
  }, []);

  useEffect(() => {
    if (mode !== 'comic') return undefined;
    let alive = true;
    setComicAnnouncementState('loading');
    fetch(cosService.getObjectUrl('announcements.json'), { cache: 'no-cache' })
      .then((response) => response.ok ? response.json() : Promise.reject(new Error('公告读取失败')))
      .then((data: unknown) => {
        if (!alive) return;
        const items = Array.isArray(data) ? data : [];
        setComicAnnouncements(items
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && item.id && item.title))
          .slice(0, 2)
          .map((item) => ({
            id: String(item.id),
            title: String(item.title),
            tag: item.tag ? String(item.tag) : '公告',
            author: item.author ? String(item.author) : '',
            time: item.time ? String(item.time) : '',
            description: item.description ? String(item.description) : '',
            image: item.image ? String(item.image) : '',
            link: item.link ? String(item.link) : '',
          })));
        setComicAnnouncementState('ready');
      })
      .catch(() => {
        if (alive) setComicAnnouncementState('error');
      });
    return () => { alive = false; };
  }, [mode, comicAnnouncementReload]);

  useEffect(() => {
    if (mode !== 'comic') return undefined;
    let alive = true;
    void cosService.loadGoodsList()
      .then((items) => {
        if (!alive) return;
        setComicAnnouncementGoods(items);
        const pairCount = Math.max(1, Math.floor(items.length / 2));
        setComicAnnouncementPairStart(Math.floor(Math.random() * pairCount) * 2);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [mode]);

  useEffect(() => {
    if (!selectedComicAnnouncement && !expandedComicAnnouncementImage) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (expandedComicAnnouncementImage) setExpandedComicAnnouncementImage('');
      else setSelectedComicAnnouncement(null);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [expandedComicAnnouncementImage, selectedComicAnnouncement]);

  useEffect(() => {
    if (!commentBook) return undefined;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusFrame = window.requestAnimationFrame(() => commentCloseButtonRef.current?.focus());
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setCommentBook(null);
        return;
      }
      if (event.key !== 'Tab') return;

      const dialog = commentDialogRef.current;
      if (!dialog) return;
      const focusable: HTMLElement[] = [];
      dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ).forEach((element) => {
        if (element.getClientRects().length > 0) focusable.push(element);
      });
      if (!focusable.length) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
      const trigger = commentDialogTriggerRef.current;
      window.requestAnimationFrame(() => trigger?.focus());
    };
  }, [commentBook]);

  useEffect(() => {
    let alive = true;
    void getAccessToken().then((token) => callArtworkApi({ action: 'artworkLikeList' }, token))
      .then((data) => {
        if (!alive) return;
        const next: Record<string, ArtworkLikeItem> = {};
        (data.items || []).forEach((item) => { next[item.id] = item; });
        setArtworkLikes(next);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [profile?.uid]);

  // 投稿免审直发：小说本新上架后立即刷新索引（novels.json 为 no-cache，重拉即最新）
  const novelIndexVersion = useAppShellStore((state) => state.novelIndexVersion);
  useEffect(() => {
    if (novelIndexVersion === 0) return;
    cosService.loadNovelList(true).then((data) => {
      setNovels(data);
    }).catch(() => {});
    // 只关注版本信号的跳变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [novelIndexVersion]);

  // 首页「今日上新」点小说本 → 切到「小说本」分类（由 appShellStore 信号触发）
  const pendingNovelCategory = useAppShellStore((state) => state.pendingNovelCategory);
  const pendingNovelId = useAppShellStore((state) => state.pendingNovelId);
  const pendingArchiveCategory = useAppShellStore((state) => state.pendingArchiveCategory);
  useEffect(() => {
    if (!pendingArchiveCategory || !allCategories.includes(pendingArchiveCategory)) return;
    setSelectedCategory(pendingArchiveCategory);
    setSelectedTag('全部');
    setSelectedAuthor('全部');
    useAppShellStore.getState().clearArchiveCategory();
  }, [pendingArchiveCategory, allCategories]);
  useEffect(() => {
    if (pendingNovelCategory === 0) return;
    setSelectedCategory('小说本');
    setSelectedTag('全部');
    setSelectedAuthor('全部');
    // 只关注意图信号的跳变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingNovelCategory]);

  // 故事接龙的「查看合订本」携带稳定 ID：强制拉取最新索引并直接打开对应阅读器。
  useEffect(() => {
    if (!pendingNovelId) return;
    let cancelled = false;
    setRequestedNovel(null);
    setSelectedCategory('小说本');
    setSelectedTag('全部');
    setSelectedAuthor('全部');
    void cosService.loadNovelList().then((latest) => {
      if (cancelled) return;
      setNovels(latest);
      const target = latest.find((novel) => novel.id === pendingNovelId) || null;
      setRequestedNovel(target);
      if (!target) onShowToast('合订本正在同步，请稍后再试');
      useAppShellStore.getState().clearPendingNovel();
    }).catch(() => {
      if (!cancelled) onShowToast('合订本索引加载失败，请稍后重试');
      useAppShellStore.getState().clearPendingNovel();
    });
    return () => { cancelled = true; };
  }, [pendingNovelId, onShowToast]);

  // 刷新归档数据 (尝试从 COS 获取 archive.json)
  const handleRefreshArchive = async (showToastNotice = true): Promise<DoujinBookItem[]> => {
    setIsLoadingArchive(true);
    try {
      const loaded = await cosService.loadArchiveData();
      if (loaded && loaded.length > 0) {
        const normalized = normalizeBookTitles(loaded);
        setBooks(normalized);
        return normalized;
      }
    } catch (err) {
      console.warn('Failed to load remote archive:', err);
    } finally {
      setIsLoadingArchive(false);
    }
    return books;
  };

  const handleArtworkLike = async (book: DoujinBookItem) => {
    if (pendingArtworkLikes.has(book.id)) return;
    const token = await getAccessToken();
    if (!token || !profile?.uid) {
      onShowToast('请先登录账号再点赞');
      useAppShellStore.getState().openLogin();
      return;
    }
    const previous = artworkLikes[book.id] || { id: book.id, likes: book.likes || 0, liked: Boolean(book.liked) };
    const nextLiked = !previous.liked;
    const optimistic = { ...previous, liked: nextLiked, likes: Math.max(0, previous.likes + (nextLiked ? 1 : -1)) };
    setArtworkLikes((current) => ({ ...current, [book.id]: optimistic }));
    setPendingArtworkLikes((current) => new Set(current).add(book.id));
    try {
      const data = await callArtworkApi({ action: 'artworkLike', id: book.id, give: nextLiked }, token);
      setArtworkLikes((current) => ({ ...current, [book.id]: { id: book.id, likes: data.likes || 0, liked: Boolean(data.liked) } }));
    } catch (error) {
      setArtworkLikes((current) => ({ ...current, [book.id]: previous }));
    } finally {
      setPendingArtworkLikes((current) => {
        const next = new Set(current);
        next.delete(book.id);
        return next;
      });
    }
  };

  const handleArtworkDelete = async (book: DoujinBookItem) => {
    if (pendingArtworkDeletes.has(book.id)) return;
    if (!profile?.uid) {
      onShowToast('请先登录账号再删除插画集');
      useAppShellStore.getState().openLogin();
      return;
    }
    if (book.uid !== profile.uid) {
      onShowToast('只能删除自己上传的插画集');
      return;
    }
    if (!window.confirm(`确定删除《${book.titleZh}》吗？图片也会一并删除，且无法恢复。`)) return;
    const token = await getAccessToken();
    if (!token) {
      onShowToast('登录状态已失效，请重新登录');
      useAppShellStore.getState().openLogin();
      return;
    }
    setPendingArtworkDeletes((current) => new Set(current).add(book.id));
    try {
      const data = await callArtworkApi({ action: 'artworkDelete', id: book.id }, token);
      setBooks(normalizeBookTitles(data.books || []));
      onShowToast('插画集已删除');
    } catch (error) {
      onShowToast(error instanceof Error ? error.message : '删除失败，请稍后重试');
    } finally {
      setPendingArtworkDeletes((current) => {
        const next = new Set(current);
        next.delete(book.id);
        return next;
      });
    }
  };

  const activateReaderBook = useCallback((book: DoujinBookItem) => {
    pageDetectionBookIdRef.current = book.id;
    const musicFile = String(book.musicFile || '');
    const musicFolder = String(book.bookFolder || book.id).replace(/^\/+|\/+$/g, '');
    const musicSource = /^[A-Za-z0-9_-]{1,64}$/.test(musicFolder) && isComicMusicFile(musicFile)
      ? cosService.getObjectUrl(`${musicFolder}/${musicFile}`)
      : '';
    if (musicSource) prepareComicMusic(musicSource);
    else stopComicMusic();
    setIsDetectingPages(false);
    if (book.secure && SecureComicReader) {
      setReadingBook(null);
      setSecureBook(book);
      setDetectedPages(null);
      return;
    }
    setSecureBook(null);
    setReadingBook(book);
    setDetectedPages(book.pages && book.pages > 0 ? book.pages : 30);
    if (!book.pages || book.pages <= 0) {
      setIsDetectingPages(true);
      void cosService.detectBookPages(book, 40).then((realPages) => {
        if (pageDetectionBookIdRef.current === book.id && realPages && realPages > 0) {
          setDetectedPages(realPages);
        }
      }).catch(() => {}).finally(() => {
        if (pageDetectionBookIdRef.current === book.id) setIsDetectingPages(false);
      });
    }
  }, []);

  const updateComicReaderHistory = (bookId: string, replace: boolean) => {
    const currentState = window.history.state && typeof window.history.state === 'object'
      ? window.history.state as ComicReaderHistoryState
      : {};
    const url = new URL(window.location.href);
    url.searchParams.set('book', bookId);
    url.searchParams.set('open', '1');
    const nextState = { ...currentState, comicReader: true, comicBookId: bookId };
    if (replace) window.history.replaceState(nextState, '', url);
    else window.history.pushState(nextState, '', url);
    readerHistoryActiveRef.current = true;
  };

  const enterComicReaderHistory = (bookId: string) => {
    const currentState = window.history.state && typeof window.history.state === 'object'
      ? window.history.state as ComicReaderHistoryState
      : {};
    if (readerHistoryActiveRef.current || currentState.comicReader) {
      updateComicReaderHistory(bookId, true);
      return;
    }

    const currentUrl = new URL(window.location.href);
    if (currentUrl.searchParams.has('book') || currentUrl.searchParams.has('open')) {
      currentUrl.searchParams.delete('book');
      currentUrl.searchParams.delete('open');
      const homeState = { ...currentState };
      delete homeState.comicReader;
      delete homeState.comicBookId;
      window.history.replaceState(homeState, '', currentUrl);
    }
    updateComicReaderHistory(bookId, false);
  };

  // 点击卡片进入阅读器。漫画站把阅读器写入一条独立历史记录，返回键回到漫画书架。
  const handleOpenBookReader = (book: DoujinBookItem) => {
    if ((book.category || '漫画本') === '漫画本' && !isMangaVisible) return;
    archiveScrollYRef.current = window.scrollY;
    if (mode === 'comic' && (book.category || '漫画本') === '漫画本') enterComicReaderHistory(book.id);
    if (!(book.secure && SecureComicReader)) soundManager.playPageTurn();
    activateReaderBook(book);
  };

  const handleCollectionBookNavigation = (book: DoujinBookItem) => {
    soundManager.playPageTurn();
    if (mode === 'comic' && (book.category || '漫画本') === '漫画本') {
      updateComicReaderHistory(book.id, true);
    }
    activateReaderBook(book);
  };

  const prefetchSecureComicReader = (book: DoujinBookItem) => {
    if (!book.secure || !loadSecureComicReader) return;
    void loadSecureComicReader().catch(() => {});
  };

  // 退出阅读器时沿浏览器历史回到漫画书架。
  const handleCloseReader = () => {
    stopComicMusic();
    const historyState = window.history.state as ComicReaderHistoryState | null;
    if (mode === 'comic' && (readerHistoryActiveRef.current || historyState?.comicReader)) {
      window.history.back();
      return;
    }
    pageDetectionBookIdRef.current = '';
    if ((readingBook?.category || '漫画本') !== '漫画本') soundManager.playScrollOpen();
    setReadingBook(null);
    setSecureBook(null);
    setDetectedPages(null);
    setIsDetectingPages(false);
  };
  const readingSwipeBack = useSwipeBackGesture(handleCloseReader, Boolean(readingBook));

  useEffect(() => {
    if (mode !== 'comic') return undefined;
    const handlePopState = (event: PopStateEvent) => {
      const historyState = event.state as ComicReaderHistoryState | null;
      if (!historyState?.comicReader) {
        stopComicMusic();
        readerHistoryActiveRef.current = false;
        pageDetectionBookIdRef.current = '';
        setReadingBook(null);
        setSecureBook(null);
        setDetectedPages(null);
        setIsDetectingPages(false);
        return;
      }
      readerHistoryActiveRef.current = true;
      const bookId = historyState.comicBookId || new URLSearchParams(window.location.search).get('book');
      const book = books.find((item) => item.id === bookId);
      if (book) activateReaderBook(book);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [activateReaderBook, books, mode]);

  useEffect(() => {
    if (mode !== 'comic' || !sharedBookId || isLoadingArchive || autoOpenedSharedBookRef.current) return;
    const book = books.find((item) => item.id === sharedBookId);
    if (!book) return;
    autoOpenedSharedBookRef.current = true;
    void handleOpenBookReader(book);
  }, [books, isLoadingArchive, mode, sharedBookId]);

  const handleEnableNotifications = async () => {
    if (isEnablingNotifications) return;
    setIsEnablingNotifications(true);
    try {
      const permission = await enableWebPush();
      setNotificationPermission(permission);
      setPushRegistered(permission === 'granted');
      if (permission === 'granted') onShowToast('新漫画上架或公告更新时会提醒你');
      else if (permission === 'denied') onShowToast('通知权限已关闭，请在浏览器设置中重新允许');
      else if (permission === 'unsupported') onShowToast('当前浏览器不支持消息推送');
      else onShowToast('尚未完成通知授权');
    } catch {
      setNotificationPermission(webPushPermission());
      setPushRegistered(false);
      onShowToast('消息通知暂时无法开启，请稍后重试');
    } finally {
      setIsEnablingNotifications(false);
    }
  };

  // 在新阅读器 DOM 提交后再瞬时定位。旧实现会先让列表平滑滚动，再替换成高度完全
  // 不同的漫画 DOM，iOS Safari 上会显示一帧空白或明显跳闪。
  useLayoutEffect(() => {
    if (readingBook || secureBook) {
      window.scrollTo({ top: 0, behavior: 'auto' });
      return;
    }
    if (archiveScrollYRef.current > 0) {
      window.scrollTo({ top: archiveScrollYRef.current, behavior: 'auto' });
    }
  }, [readingBook, secureBook]);

  // 点击后直接打开系统分享菜单；不支持 Web Share 的环境复制作品链接。
  const handleShareBook = async (book: DoujinBookItem) => {
    soundManager.playCoin();
    const title = `《${book.titleZh}》`;
    const shareUrl = `${window.location.origin}/book/${encodeURIComponent(book.id)}`;
    try {
      if (typeof navigator.share === 'function') {
        await navigator.share({ title, text: `${title} 利韩同人`, url: shareUrl });
        return;
      }
      await navigator.clipboard.writeText(shareUrl);
      onShowToast('作品链接已复制');
    } catch (error) {
      if ((error as DOMException)?.name === 'AbortError') return;
      try {
        await navigator.clipboard.writeText(shareUrl);
        onShowToast('分享菜单不可用，作品链接已复制');
      } catch {
        onShowToast(`请复制作品链接：${shareUrl}`);
      }
    }
  };

  // 过滤同人本列表
  const filteredBooks = useMemo(() => books.filter((book) => {
    const matchCat = (book.category || '漫画本') === selectedCategory;
    const matchTag = selectedTag === '全部' ||
      (selectedTag === '合集' ? !!book.collectionId : book.tags.includes(selectedTag));
    const matchAuthor =
      selectedAuthor === '全部' || (book.circle || '未知').trim() === selectedAuthor;
    const q = searchQuery.trim().toLowerCase();
    const matchSearch =
      !q ||
      book.titleZh.toLowerCase().includes(q) ||
      (book.titleJp && book.titleJp.toLowerCase().includes(q)) ||
      book.circle.toLowerCase().includes(q) ||
      (book.source && book.source.toLowerCase().includes(q)) ||
      (book.translator && book.translator.toLowerCase().includes(q)) ||
      (book.typesetter && book.typesetter.toLowerCase().includes(q)) ||
      getDisplayBookTags(book).some((t) => t.toLowerCase().includes(q));

    return matchCat && matchTag && matchAuthor && matchSearch;
  }), [books, searchQuery, selectedAuthor, selectedCategory, selectedTag]);

  // 漫画站的 ID 按 lh-NNN 递增，数字越大收录越新；主站内容仍按更新时间排序。
  const sortedBooks = useMemo(() => {
    const getTime = (b: DoujinBookItem) =>
      new Date(b.updatedAt || b.createdAt || 0).getTime() || 0;
    const arr = [...filteredBooks];
    if (isMangaVisible && sortBy === 'comments') {
      arr.sort((a, b) => {
        const countDiff = (Number(comicCommentCounts[b.id]) || 0) - (Number(comicCommentCounts[a.id]) || 0);
        if (countDiff !== 0) return countDiff;
        const timeDiff = getTime(b) - getTime(a);
        if (timeDiff !== 0) return timeDiff;
        return String(b.id).localeCompare(String(a.id), 'zh-CN', { numeric: true });
      });
    } else if (sortBy === 'new') {
      if (isMangaVisible) {
        const getComicNumber = (id: string) => {
          const match = id.match(/^lh-(\d+)$/i);
          return match ? Number(match[1]) : -1;
        };
        arr.sort((a, b) => getComicNumber(b.id) - getComicNumber(a.id));
      } else {
        arr.sort((a, b) => {
          const diff = getTime(b) - getTime(a);
          if (diff !== 0) return diff;
          const pageDiff = (b.pages || 0) - (a.pages || 0);
          if (pageDiff !== 0) return pageDiff;
          return String(b.id).localeCompare(String(a.id), 'zh-CN', { numeric: true });
        });
      }
    } else {
      arr.sort((a, b) => {
        const diff = (b.pages || 0) - (a.pages || 0);
        if (diff !== 0) return diff;
        const timeDiff = getTime(b) - getTime(a);
        if (timeDiff !== 0) return timeDiff;
        return String(b.id).localeCompare(String(a.id), 'zh-CN', { numeric: true });
      });
    }
    return sortReversed ? arr.reverse() : arr;
  }, [comicCommentCounts, filteredBooks, isMangaVisible, sortBy, sortReversed]);

  const visibleBooks = useMemo(
    () => sortedBooks.slice(0, visibleBookCount),
    [sortedBooks, visibleBookCount]
  );

  useEffect(() => {
    setVisibleBookCount(PAGE_SIZE);
  }, [searchQuery, selectedAuthor, selectedCategory, selectedTag, sortBy, sortReversed]);

  useEffect(() => {
    if (!linkedBookId) return;
    const index = sortedBooks.findIndex((book) => book.id === linkedBookId);
    if (index >= visibleBookCount) setVisibleBookCount(index + 1);
  }, [linkedBookId, sortedBooks, visibleBookCount]);

  useEffect(() => {
    const sentinel = loadMoreElement;
    if (!sentinel || visibleBookCount >= sortedBooks.length || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisibleBookCount((count) => Math.min(count + PAGE_SIZE, sortedBooks.length));
      }
    }, { rootMargin: '600px 0px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loadMoreElement, sortedBooks.length, visibleBookCount]);

  useEffect(() => {
    if (!linkedBookId) return;
    const timer = window.setTimeout(() => {
      document.getElementById(`book-card-${linkedBookId}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }, 120);
    const clearHighlight = window.setTimeout(() => setLinkedBookId(''), 3200);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(clearHighlight);
    };
  }, [linkedBookId]);

  // 处理封面加载失败
  const handleCoverError = (bookId: string) => {
    setFailedCovers((prev) => new Set(prev).add(bookId));
  };

  // ==========================================
  // 🔒 加密归档阅读模式（自动解析弹窗 → Canvas 瀑布流）
  // 放在长图模式之前：敏感本子绝不允许落到任何图片直链渲染路径上
  // ==========================================
  if (secureBook && isMangaVisible && SecureComicReader) {
    return (
      <React.Suspense
        fallback={
          <SecureComicLoadingDialog
            title="正在准备阅读器"
            message="准备完成后会自动开始解析。"
            onClose={handleCloseReader}
          />
        }
      >
        <SecureComicReader
          key={secureBook.id}
          book={secureBook}
          collectionBooks={activeCollectionBooks}
          onNavigateCollectionBook={handleCollectionBookNavigation}
          onClose={handleCloseReader}
          onShowToast={onShowToast}
          onCommentCountChange={refreshComicCommentCounts}
          commentPreviewMode={commentPreviewMode}
        />
      </React.Suspense>
    );
  }

  // ==========================================
  // 📖 无缝长图阅读模式 (基于腾讯云 COS CDN 映射)
  // ==========================================
  if (readingBook && ((readingBook.category || '漫画本') !== '漫画本' || isMangaVisible)) {
    const totalPages = detectedPages || readingBook.pages || 30;
    const hasComicMusic = isComicMusicFile(readingBook.musicFile);
    const uploaderNote = readingBook.uploaderNote?.trim() || (
      import.meta.env.DEV && new URLSearchParams(window.location.search).get('previewNote') === '1'
        ? '感谢你打开这本漫画。希望这段故事能陪你度过一段轻松的时光。'
        : ''
    );
    const hasUploaderNote = Boolean(uploaderNote);
    const hasReaderIntro = hasComicMusic || hasUploaderNote;
    const pagesList = Array.from({ length: totalPages }, (_, i) => i + 1);

    // 长图主体内容：无间隙、块级排列、消除所有图片缝隙
    const renderLongStripContent = () => (
      <div className="comic-reader-content bg-[#F6F1E3] rounded-lg overflow-hidden border-2 border-[#1E4334] shadow-xl" style={{ touchAction: 'pan-x pan-y pinch-zoom' }}>
        {pagesList.map((pageNum) => {
          const pageUrls = cosService.getPageUrlCandidates(readingBook, pageNum);
          const pageUrl = pageUrls[0];

          return (
              <div key={`${readingBook.id}-${pageNum}-${pageUrl}`} className="-mt-px">
              <LazyComicPage
                pageNumber={pageNum}
                src={pageUrl}
                srcCandidates={pageUrls}
                alt={`${readingBook.titleZh} 第 ${pageNum} 页`}
                className="relative w-full block m-0 p-0 leading-none"
                referrerPolicy="no-referrer"
              />
            </div>
          );
        })}
      </div>
    );

    return (
      <div
        id="seamless-doujin-reader"
        className="relative w-full select-text pb-12"
        style={readingSwipeBack.style}
        onTouchStart={readingSwipeBack.onTouchStart}
        onTouchMove={readingSwipeBack.onTouchMove}
        onTouchEnd={readingSwipeBack.onTouchEnd}
        onTouchCancel={readingSwipeBack.onTouchCancel}
      >
        <CollectionNavigationBar
          books={activeCollectionBooks}
          currentBookId={readingBook.id}
          onNavigate={handleCollectionBookNavigation}
          frameClassName="max-w-2xl"
        />
        <ComicReaderHeader book={readingBook} onClose={handleCloseReader} hasReaderIntro={hasReaderIntro} />

        {hasUploaderNote && (
          <section className="comic-reader-content relative isolate mb-2 overflow-hidden rounded-lg border-[0.5px] border-[var(--amber-6)] bg-[var(--amber-2)] px-3.5 py-3 text-[var(--green-12)]">
            <CardPatternOverlay opacity={0.08} mode="multiply" />
            <h3 className="relative z-10 mb-1 text-xs font-semibold">想说的话</h3>
            <p className="relative z-10 whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--amber-12)]">{uploaderNote}</p>
          </section>
        )}

        {hasComicMusic && (
          <ComicMusicPlayer title={readingBook.musicTitle || readingBook.titleZh} />
        )}

        {/* 无缝长图展示区 */}
        {renderLongStripContent()}

        <CollectionFooterNavigation
          books={activeCollectionBooks}
          currentBookId={readingBook.id}
          onNavigate={handleCollectionBookNavigation}
          frameClassName="max-w-2xl"
          className="comic-navigation-before-comments"
        />

        {mode === 'comic' && (
          <MangaCommentSection
            bookId={readingBook.id}
            bookTitle={readingBook.titleZh}
            onShowToast={onShowToast}
            onCommentCountChange={refreshComicCommentCounts}
            previewMode={commentPreviewMode}
          />
        )}

      </div>
    );
  }

  const isIllustrationCategory = selectedCategory === '插画集';
  const isComicMasonry = isMangaVisible && selectedCategory === '漫画本';
  const isMasonryCategory = isIllustrationCategory || isComicMasonry;

  // ==========================================
  // 📚 典藏本列表主视图 (coverFile 映射为 腾讯云 COS CDN 链接)
  // ==========================================
  return (
    <div id="doujinshi-archive-root" className="space-y-2 px-3 sm:px-4 text-[#2C241D] select-text">
      {mode === 'comic' && selectedComicAnnouncement && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/60 p-3"
          onClick={() => {
            soundManager.playWoodTap();
            setSelectedComicAnnouncement(null);
          }}
        >
          <div
            className="relative w-full max-w-md text-[#1E4334] drop-shadow-2xl"
            role="dialog"
            aria-modal="true"
            aria-labelledby="comic-announcement-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => {
                soundManager.playWoodTap();
                setSelectedComicAnnouncement(null);
              }}
              className="absolute right-3 top-4 z-30 flex h-7 w-7 items-center justify-center rounded-full bg-[#1E4334] text-xs font-bold text-[#F4EADB] shadow-xs hover:bg-[#2C5C46] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--green-12)]"
              aria-label="关闭公告详情"
            >
              ✕
            </button>
            <div className="rules-scroll-rod z-20 w-full" aria-hidden="true" />
            <div className="rules-scroll-paper relative z-10 mx-3 max-h-[70dvh] overflow-y-auto px-4 pb-5 pt-4 sm:px-5">
              <div className="relative mb-2.5 flex min-w-0 items-center justify-between gap-2 border-b-2 border-[#C5A059] pb-2 pr-8">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-xl" aria-hidden="true">✨</span>
                  <h2 id="comic-announcement-title" className="comic-title-font truncate font-serif-title text-sm font-bold text-[#1E4334] sm:text-base">
                    {selectedComicAnnouncement.title}
                  </h2>
                </div>
                <span className="shrink-0 rounded-md bg-[#1E4334] px-2 py-0.5 text-[10px] font-bold text-[#F9E79F] shadow-2xs">
                  {selectedComicAnnouncement.tag}
                </span>
              </div>
              {(selectedComicAnnouncement.time || selectedComicAnnouncement.author) && (
                <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-[#DECDB3] bg-[#FAF3E3] p-2 text-[11px] text-[#6B5138]">
                  {selectedComicAnnouncement.time && (
                    <div className="flex items-center gap-1">
                      <Calendar size={12} className="shrink-0 text-[#8C6226]" aria-hidden="true" />
                      <time>{selectedComicAnnouncement.time}</time>
                    </div>
                  )}
                  {selectedComicAnnouncement.author && <span>✍️ {selectedComicAnnouncement.author}</span>}
                </div>
              )}
              {selectedComicAnnouncement.image && (
                <button
                  type="button"
                  className="group relative mb-3 block w-full cursor-zoom-in focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--green-12)]"
                  onClick={() => setExpandedComicAnnouncementImage(selectedComicAnnouncement.image || '')}
                  aria-label="放大查看公告图片"
                >
                  <img src={selectedComicAnnouncement.image} alt={selectedComicAnnouncement.title} className="aspect-video w-full rounded-lg border border-[#D5C19A] object-cover shadow-xs" />
                  <span className="absolute bottom-2 right-2 rounded-full bg-black/65 px-2 py-1 text-[10px] font-bold text-white opacity-90">点击放大</span>
                </button>
              )}
              {selectedComicAnnouncement.description && (
                <p className="whitespace-pre-wrap rounded-lg border border-[#E5DAC4] bg-[#FAF6ED] p-2.5 text-xs font-medium leading-relaxed text-[#4A4036] sm:text-sm">
                  {selectedComicAnnouncement.description}
                </p>
              )}
              <figure className="rules-scroll-hange relative mt-4 flex flex-wrap items-center justify-center gap-3 border-t border-dashed border-[#C5A059] pt-3">
                <img src="/images/rules-hange-tea.png" alt="端着茶杯的韩吉" className="pixel-art w-20 shrink-0 cursor-pointer transition-transform active:scale-90 sm:w-24" onClick={() => onShowToast('☕ 韩吉：快去逛逛吧！')} />
                <div className="relative max-w-[9.5rem] rounded-xl border-2 border-[#1E4334] bg-[#FAF6ED] px-3 py-1.5 font-retro-jp text-[11px] leading-snug text-[#1E4334] shadow-xs">
                  {comicAnnouncementHangeLine}
                  <span className="absolute -left-[7px] top-1/2 h-3 w-3 -translate-y-1/2 rotate-45 border-b-2 border-l-2 border-[#1E4334] bg-[#FAF6ED]" aria-hidden="true" />
                </div>
                {selectedComicAnnouncement.link && (
                  <a href={selectedComicAnnouncement.link} target="_blank" rel="noreferrer" onClick={() => soundManager.playWoodTap()} className="flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#C5A059] bg-[#1E4334] px-4 py-1.5 text-xs font-bold text-[#F9E79F] shadow-md transition-colors hover:bg-[#2C5C46] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--green-12)]">
                    前往链接 ➜
                  </a>
                )}
              </figure>
            </div>
            <div className="rules-scroll-rod rules-scroll-rod-bottom z-20 w-full" aria-hidden="true" />
          </div>
        </div>,
        document.body
      )}
      {mode === 'comic' && expandedComicAnnouncementImage && typeof document !== 'undefined' && createPortal(
        <div className="fixed inset-0 z-[1300] flex cursor-zoom-out items-center justify-center bg-black/90 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label="公告图片预览" onClick={() => setExpandedComicAnnouncementImage('')}>
          <button type="button" className="absolute right-3 top-3 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-white/50 bg-black/70 text-lg text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-white" onClick={() => setExpandedComicAnnouncementImage('')} aria-label="关闭图片预览">✕</button>
          <img src={expandedComicAnnouncementImage} alt={selectedComicAnnouncement?.title || '公告图片'} className="max-h-[calc(100dvh-32px)] max-w-full object-contain shadow-2xl" onClick={(event) => event.stopPropagation()} />
        </div>,
        document.body
      )}
      {mode === 'comic' && commentBook && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[1250] flex min-h-[100dvh] items-center justify-center overflow-y-auto overscroll-contain bg-black/55 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))]"
          onClick={(event) => {
            if (event.target !== event.currentTarget) return;
            soundManager.playWoodTap();
            setCommentBook(null);
          }}
        >
          <div
            ref={commentDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="comic-comments-dialog-title"
            tabIndex={-1}
            className="comic-paper-surface flex max-h-[calc(100dvh-1.5rem)] min-h-0 w-full max-w-2xl flex-col overflow-hidden rounded-[22px] border-[0.5px] border-[var(--amber-6)] text-[var(--green-12)] focus:outline-none"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="flex shrink-0 items-center justify-between gap-3 border-b-[0.5px] border-[var(--gray-6)] px-4 py-3">
              <div className="min-w-0">
                <h2 id="comic-comments-dialog-title" className="truncate text-sm font-semibold">{commentBook.titleZh}</h2>
              </div>
              <button
                ref={commentCloseButtonRef}
                type="button"
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--gray-11)] transition-colors duration-150 ease-out hover:bg-[var(--gray-3)] hover:text-[var(--gray-12)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--amber-8)]"
                onClick={() => {
                  soundManager.playWoodTap();
                  setCommentBook(null);
                }}
                aria-label="关闭评论区"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 sm:px-4 sm:pb-4">
              <MangaCommentSection
                bookId={commentBook.id}
                bookTitle={commentBook.titleZh}
                onShowToast={onShowToast}
                onCommentCountChange={refreshComicCommentCounts}
                previewMode={commentPreviewMode}
              />
            </div>
          </div>
        </div>,
        document.body
      )}
      {mode === 'comic' && (
        <>
          <TeaPartyInteractiveZipline onShowToast={onShowToast} />
          <div className="flex min-h-11 items-center justify-between gap-3 px-2">
            <a
              href="https://levihan.asia/"
              className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap px-1 text-xs font-semibold text-[var(--green-12)] transition-opacity hover:opacity-75 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--amber-8)]"
            >
              <Heart size={14} className="text-[var(--violet-11)]" fill="currentColor" aria-hidden="true" />
              <span>levihan.asia</span>
              <ArrowUpRight size={13} className="text-[var(--gray-11)]" aria-hidden="true" />
            </a>
            <button
              type="button"
              onClick={() => void handleEnableNotifications()}
              disabled={isEnablingNotifications || notificationPermission === 'unsupported'}
              aria-busy={isEnablingNotifications}
              className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap px-1 text-xs font-semibold transition-opacity hover:opacity-75 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--amber-8)] disabled:cursor-not-allowed disabled:opacity-70"
            >
              <Bell size={14} className="text-[var(--green-12)]" aria-hidden="true" fill={pushRegistered ? 'currentColor' : 'none'} />
              <span className="text-[var(--gray-11)]">
                {isEnablingNotifications
                  ? '正在开启…'
                  : pushRegistered
                    ? '更新通知已开启'
                    : notificationPermission === 'denied'
                      ? '通知权限已关闭'
                      : notificationPermission === 'unsupported'
                        ? '当前浏览器不支持通知'
                        : '开启更新通知'}
              </span>
            </button>
          </div>
          <ComicSupportersTicker />
          <section
            aria-labelledby="comic-announcements-heading"
            className="overflow-hidden rounded-2xl border-[0.5px] border-[#E8E1CE] bg-[var(--bg-card)] shadow-[0_1px_3px_rgba(0,0,0,0.04)]"
          >
            <h2 id="comic-announcements-heading" className="flex items-center gap-2 bg-[var(--green-12)] px-3.5 py-3 text-sm font-bold text-white sm:text-base">
              <span className="grid h-3.5 w-3.5 place-items-center rounded-full bg-[var(--cyan-8)]"><span className="h-1.5 w-1.5 rounded-full bg-[var(--green-12)]" /></span>
              <span>站内公告</span>
            </h2>
            {comicAnnouncementState === 'loading' && (
              <p className="py-1 text-xs text-[var(--amber-12)]" role="status">公告加载中…</p>
            )}
            {comicAnnouncementState === 'error' && (
              <button
                type="button"
                onClick={() => setComicAnnouncementReload((value) => value + 1)}
                className="min-h-11 rounded-sm px-2 text-xs text-[var(--amber-12)] underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--green-12)]"
              >
                公告暂时无法加载，点击重试
              </button>
            )}
            {comicAnnouncementState === 'ready' && comicAnnouncements.length === 0 && (
              <p className="py-1 text-xs text-[var(--amber-12)]">暂无公告</p>
            )}
            {comicAnnouncementState === 'ready' && comicAnnouncements.length > 0 && (
              <ul className="divide-y divide-[#E8E1CE] bg-[var(--bg-card)]">
                {comicAnnouncements.slice(0, 2).map((item, index) => {
                  const character = comicAnnouncementGoods.length >= 2
                    ? comicAnnouncementGoods[(comicAnnouncementPairStart + index) % comicAnnouncementGoods.length]
                    : undefined;
                  return <li
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    aria-haspopup="dialog"
                    onClick={() => {
                      soundManager.playWoodTap();
                      setSelectedComicAnnouncement(item);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        soundManager.playWoodTap();
                        setSelectedComicAnnouncement(item);
                      }
                    }}
                    className="flex min-h-[76px] min-w-0 cursor-pointer items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-[#F8F5EC] focus-visible:outline focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-[var(--green-8)]"
                  >
                    <span className="comic-announcement-character">
                      {character && <img src={cosService.getGoodsThumbUrl(character.file, 240)} alt="" loading="lazy" decoding="async" />}
                    </span>
                    <div className="min-w-0 flex-1 self-center">
                      <h3 className={`comic-title-font comic-announcement-title min-w-0 truncate text-base font-semibold ${index === 0 ? 'text-[var(--violet-11)]' : 'text-[var(--green-9)]'}`}>{item.title}</h3>
                      <div className="mt-1 flex min-w-0 items-center justify-between gap-2">
                        <span className="comic-announcement-character-tag min-w-0">{item.tag}</span>
                        {item.time && <time className="shrink-0 text-xs text-[var(--amber-12)]">{item.time}</time>}
                      </div>
                      {item.description && (
                        <p className="mt-1 line-clamp-2 text-xs leading-snug text-[var(--amber-12)]">{item.description}</p>
                      )}
                    </div>
                  </li>;
                })}
              </ul>
            )}
          </section>
        </>
      )}
      {/* 典藏公约红线轻量提示 */}
      <div className={`mb-1 rounded-2xl px-3 py-3 font-retro-jp text-xs ${isMangaVisible ? 'border-2 border-[#C9232C] bg-[#C9232C] text-white' : 'bg-[#FBF0EE] text-[#1E4334] border-l-3 border-[#C0392B] shadow-2xs'}`}>
        本专区由利韩同好自发分享。<b>严禁倒卖商用、严禁转传闲鱼微店</b>，请共同守护创作者的心血。
      </div>

      {/* 筛选与搜索栏 */}
        <div className={`bg-[var(--amber-1)] rounded-xl p-2 sm:p-2.5 space-y-2 ${isMangaVisible ? '' : 'border-[0.5px] border-[#D5C9AF]'}`}>
        {/* 分类栏与标签 (多行跟随设备动态切换) */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 text-xs font-retro-jp">
          {!isMangaVisible && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-xs font-pixel text-[#8C7A68] mr-1 shrink-0 whitespace-nowrap">分类:</span>
              {allCategories.map((cat) => (
                <button
                  key={cat}
                  onClick={() => {
                    soundManager.playBlip();
                    setSelectedCategory(cat);
                    setSelectedTag('全部');
                    setSelectedAuthor('全部');
                  }}
                  className={`px-2.5 py-1 rounded-xs ${isMangaVisible ? 'border-0' : 'border'} transition-all cursor-pointer text-xs shrink-0 whitespace-nowrap select-none active:scale-95 ${
                    selectedCategory === cat
                      ? 'bg-[#1E4334] text-[#F9E79F] border-[#1E4334] font-bold shadow-xs'
                      : 'bg-[#FAF5E8] text-[#5B4636] border-[#D5C9AF] hover:bg-[#F3EAD5] active:bg-[#EAE2CE]'
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}

          {/* 标签行：漫画本的标签与小说本不通用，小说本模块有自己的题材筛选，此处隐藏 */}
          {(selectedCategory === '插画集' || selectedCategory === '漫画本') && (
            <div className={`flex ${isMangaVisible ? 'flex-col gap-1' : 'flex-wrap items-center gap-1 pt-1 sm:pt-0 sm:border-l sm:border-dashed sm:border-[#D5C9AF] sm:pl-2'}`}>
              {isMangaVisible ? (
              <span className="flex items-center gap-1.5 shrink-0 whitespace-nowrap text-sm font-pixel font-bold text-[var(--gray-12)]"><span className="h-2 w-2 rounded-full bg-[var(--amber-9)]" />分类标签</span>
              ) : (
                <span className="text-xs font-pixel text-[#8C7A68] mr-1 shrink-0 whitespace-nowrap">标签:</span>
              )}
              <div className="flex flex-wrap items-center gap-1">
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={selectedTag === tag}
                    onClick={() => {
                      soundManager.playBlip();
                      setSelectedTag(tag);
                    }}
                    className={isMangaVisible ? 'comic-tag-filter font-retro-jp' : `px-3 py-1.5 rounded-[24px] border text-xs font-retro-jp transition-colors cursor-pointer whitespace-nowrap shrink-0 select-none active:scale-95 ${
                      selectedTag === tag
                        ? 'bg-[var(--green-12)] text-white border-[var(--green-12)] font-bold'
                        : 'bg-[var(--bg-card)] text-[var(--gray-12)] border-[var(--amber-6)] hover:bg-[var(--amber-3)]'
                    }`}
                  >
                    <span className={isMangaVisible ? `comic-ink-tag${selectedTag === tag ? ' is-selected' : ''}` : ''}>
                      {tag === '全部' && <span aria-hidden="true">★ </span>}
                      {tag}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 检索、作者与排序共享一行；窄屏按空间换行。 */}
        {(selectedCategory === '插画集' || selectedCategory === '漫画本') && (
          <div className={`grid ${isMangaVisible ? 'grid-cols-[minmax(0,1fr)_145px] sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]' : 'grid-cols-1'} gap-2 pt-2 ${isMangaVisible ? '' : 'border-t border-dashed border-[#E0D5BE]'} ${!isMangaVisible && selectedCategory === '漫画本' ? 'sm:grid-cols-[minmax(0,1fr)_minmax(148px,0.7fr)_minmax(160px,0.75fr)]' : !isMangaVisible ? 'sm:grid-cols-[minmax(0,1fr)_minmax(160px,0.75fr)]' : ''}`}>
            <div className="relative min-w-0">
              {isMangaVisible && <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--gray-9)]" />}
              <input
                type="text"
                aria-label={selectedCategory === '漫画本' ? '检索漫画' : '检索插画集'}
                placeholder="检索标题、作者、汉化…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className={`min-h-11 w-full ${isMangaVisible ? 'comic-search-field pl-9' : 'rounded-xl border-[0.5px] border-[var(--amber-12)] bg-[var(--bg-card)] px-3'} text-xs text-[var(--gray-12)] placeholder:text-[var(--gray-11)] ${selectedCategory === '漫画本' ? 'focus:placeholder:text-transparent' : ''} focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--green-8)] ${searchQuery ? 'pr-11' : ''}`}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="清除检索"
                  className="absolute right-0.5 top-1/2 grid min-h-10 min-w-10 -translate-y-1/2 place-items-center rounded-sm text-[var(--amber-12)] hover:bg-[var(--amber-3)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--green-12)]"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>

            {selectedCategory === '漫画本' && (
              <label className={`flex min-h-11 min-w-0 items-center justify-center gap-1 rounded-xl px-2 text-center text-xs ${isMangaVisible ? 'comic-author-filter gap-1.5 border-[0.5px] border-[var(--amber-6)] bg-[var(--bg-card)] text-[var(--gray-11)]' : 'text-[var(--amber-12)]'}`}>
                <span className="flex shrink-0 items-center">{isMangaVisible ? '🎨 作者:' : '作者'}</span>
                <select
                  value={selectedAuthor}
                  onChange={(e) => {
                    soundManager.playBlip();
                    setSelectedAuthor(e.target.value);
                  }}
                  className={`min-h-10 min-w-0 w-full border-0 bg-transparent px-0.5 text-right text-xs text-[var(--gray-12)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--green-8)] ${isMangaVisible ? 'max-w-20' : 'rounded-xl border-[0.5px] border-[var(--amber-12)] bg-[var(--amber-2)] px-2'}`}
                >
                  {allAuthors.map((author) => <option key={author} value={author}>{author}</option>)}
                </select>
              </label>
            )}

            {isMangaVisible ? (
              <div className="col-span-full flex min-h-11 items-center gap-2 text-sm text-[var(--gray-9)]">
                <span className="shrink-0">排序</span>
                <button type="button" aria-pressed={sortBy === 'new'} onClick={() => { soundManager.playBlip(); setSortBy('new'); setSortReversed(false); }} className={`min-h-11 px-1 font-semibold ${sortBy === 'new' ? 'text-[var(--green-12)]' : 'text-[var(--gray-11)]'}`}>{sortBy === 'new' && sortReversed ? '最早发布' : '最新发布'}</button>
                <span aria-hidden="true" className="text-[var(--amber-6)]">|</span>
                <button type="button" aria-pressed={sortBy === 'pages'} onClick={() => { soundManager.playBlip(); setSortBy('pages'); setSortReversed(false); }} className={`min-h-11 px-1 font-semibold ${sortBy === 'pages' ? 'text-[var(--green-12)]' : 'text-[var(--gray-11)]'}`}>{sortBy === 'pages' && sortReversed ? '页数最少' : '页数最多'}</button>
                <span aria-hidden="true" className="text-[var(--amber-6)]">|</span>
                <button type="button" aria-pressed={sortBy === 'comments'} onClick={() => { soundManager.playBlip(); setSortBy('comments'); setSortReversed(false); }} className={`min-h-11 px-1 font-semibold ${sortBy === 'comments' ? 'text-[var(--green-12)]' : 'text-[var(--gray-11)]'}`}>{sortBy === 'comments' && sortReversed ? '评论最少' : '评论最多'}</button>
                <button type="button" onClick={() => { soundManager.playBlip(); setSortReversed((reversed) => !reversed); }} aria-label={sortReversed ? '恢复默认排序' : '反转当前排序'} className="ml-auto grid h-11 w-11 shrink-0 place-items-center rounded-lg border-[0.5px] border-[var(--amber-6)] bg-[var(--bg-card)] text-[var(--gray-11)] hover:bg-[var(--amber-3)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--green-8)]"><ArrowUpDown size={16} /></button>
              </div>
            ) : <label className="flex min-h-11 min-w-0 items-center gap-2 text-xs text-[var(--amber-12)]">
              <span className="flex min-h-11 shrink-0 items-center">排序</span>
              <select
                value={sortBy}
                onChange={(e) => {
                  soundManager.playBlip();
                  setSortBy(e.target.value as 'pages' | 'new');
                }}
                className={`min-h-11 min-w-0 w-full rounded-xl ${isMangaVisible ? 'border-[0.5px] border-[var(--amber-6)]' : 'border-[0.5px] border-[var(--amber-12)]'} bg-[var(--amber-2)] px-2 text-xs text-[var(--gray-12)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--green-8)]`}
              >
                <option value="new">从新到旧</option>
                <option value="pages">页数多到少</option>
              </select>
            </label>}
          </div>
        )}
      </div>

      {/* 小说本 = 专属视图：分类切换（合订本 / 同好来稿）+ 瀑布流 */}
      {selectedCategory === '小说本' && (
        <NovelModule
          searchQuery={searchQuery}
          novels={novels}
          isLoading={isNovelsLoading}
          onShowToast={onShowToast}
          initialReadingNovel={requestedNovel}
        />
      )}

      {/* 插画集使用双列瀑布流；漫画站仍保持规整网格。 */}
      {selectedCategory !== '小说本' && (selectedCategory !== '漫画本' || isMangaVisible) && (
        <>
        <div className={isIllustrationCategory ? 'columns-1 sm:columns-2 gap-3.5 sm:gap-4.5 w-full' : isComicMasonry ? 'grid grid-cols-1 md:grid-cols-2 gap-2 w-full items-stretch' : 'grid grid-cols-1 sm:grid-cols-2 gap-3.5 sm:gap-4.5 w-full items-stretch'}>
        {visibleBooks.map((book) => {
          // 通过 COS 逻辑层动态生成封面 CDN 地址
          const coverUrl = cosService.getCoverUrl(book);
          const isMangaBook = (book.category || '漫画本') === '漫画本';
          const commentCount = comicCommentCounts[book.id] || 0;
          const like = artworkLikes[book.id] || { id: book.id, likes: book.likes || 0, liked: Boolean(book.liked) };

          return (
            <div
              id={`book-card-${book.id}`}
              key={book.id}
              onPointerEnter={() => prefetchSecureComicReader(book)}
              onClick={() => handleOpenBookReader(book)}
              className={`${isComicMasonry ? 'comic-manga-card' : ''} ${isIllustrationCategory ? 'mb-2.5 sm:mb-4 break-inside-avoid' : ''} ${isMangaVisible ? 'grid grid-cols-[minmax(100px,0.36fr)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] items-stretch gap-x-3 gap-y-0 bg-[var(--bg-card)] border-[0.5px] border-[#E8E1CE] shadow-[0_1px_3px_rgba(0,0,0,0.04)] hover:shadow-[0_2px_6px_rgba(0,0,0,0.05)]' : 'flex flex-col justify-between space-y-2.5 bg-[#FFFEEF] border-2 border-[#D5C9AF] hover:border-[#1E4334] hover:shadow-md'} rounded-xl p-3.5 sm:p-5 transition-all group select-none cursor-pointer w-full ${isMasonryCategory ? '' : 'h-full'} ${linkedBookId === book.id ? 'border-[#E5A93C] ring-4 ring-[#E5A93C]/35 shadow-xl animate-pulse' : ''}`}
              style={{ contentVisibility: 'auto', containIntrinsicSize: isComicMasonry ? undefined : '720px' }}
              title={book.secure ? '点击后自动解析并打开' : isIllustrationCategory ? '点击打开插画集' : '点击直接打开查看无缝长图'}
            >
              {isMangaVisible ? (
                <>
                  {/* 封面图片展示区：插画集与漫画本共用 COS 映射，点击卡片进入长图阅读。 */}
                <div className={`relative row-start-1 col-start-1 w-full h-full aspect-[2/3] ${isMangaVisible ? '' : 'bg-[#FAF5E8] border border-[#E0D5BE] group-hover:border-[#1E4334]'} rounded-xs overflow-hidden flex items-center justify-center transition-colors`}>
                  {book.secure ? (
                    // 敏感本：内页在 COS 上只有密文，读不到任何图片。
                    // 但后台可以「单独上传一张封面」——它不参与加密，落在 {目录}/cover.<ext>，
                    // 面向前台公开可读；有这张才显示封面，没有就退回冷色隔离占位。
                    book.coverFile && !failedCovers.has(book.id) ? (
                      <img
                        src={coverUrl}
                        alt={book.titleZh}
                        title="封面公开展示；点击后自动解析正文"
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                        onError={() => handleCoverError(book.id)}
                      />
                    ) : (
                      <div className={`flex flex-col p-3 text-center w-full h-full items-center justify-center ${isMangaVisible ? '' : 'bg-[#EDEFF2]'}`}>
                        <div className="text-3xl">🔒</div>
                        <div className="font-mono text-[10px] text-[#5F6368] mt-2 tracking-wide">RESOURCE ISOLATED</div>
                        <div className="font-pixel text-xs text-[#1E3A2B] mt-2 font-bold break-words">{book.titleZh}</div>
                        <div className="font-mono text-[9px] text-[#9AA0A6] mt-1 break-all px-1">
                          node://isolated/{book.id}
                        </div>
                        <div className="text-[10px] text-[#B7791F] mt-2">点击后自动解析</div>
                      </div>
                    )
                  ) : !failedCovers.has(book.id) ? (
                    <img
                      src={coverUrl}
                      alt={book.titleZh}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                      onError={() => handleCoverError(book.id)}
                    />
                  ) : (
                    <div className="flex flex-col p-2 text-center w-full h-full items-center justify-center">
                      <div className="text-2xl">{isIllustrationCategory ? '🎨' : '📖'}</div>
                      <div className="font-pixel text-xs text-[#1E4334] mt-1 font-bold">{book.titleZh}</div>
                      <div className="text-[10px] text-[#8C7A68] mt-0.5 font-mono">{book.bookFolder || book.id}/{book.coverFile || 'image01.webp'}</div>
                      <div className="text-[10px] text-[#B7791F] mt-0.5">{isIllustrationCategory ? '图片暂不可用' : '封面暂不可用'}</div>
                    </div>
                  )}
                </div>
                  <div className="col-start-2 row-start-1 min-w-0 self-stretch flex flex-col">
                    {/* 漫画本敏感标记放在标题前，插画集继续显示分类标记。 */}
                <div className={`flex w-full min-w-0 items-start justify-between gap-1.5 ${isMangaVisible ? 'self-start' : ''}`}>
                  <div className="min-w-0 flex-1">
                    {!isMangaBook && (
                      <div className="mb-1 flex items-center gap-1.5 flex-wrap">
                        <span className="font-pixel text-[10px] sm:text-xs px-2 py-0.5 bg-[#1E4334] text-[#F9E79F] rounded-xs font-bold whitespace-nowrap">
                          插画集
                        </span>
                        {book.pages && (
                          <span className="text-xs font-retro-jp text-[#8C7A68] whitespace-nowrap">
                            {book.pages}P
                          </span>
                        )}
                      </div>
                    )}
                    {book.category !== '插画集' && <h3 className={`comic-title-font ${isMangaVisible ? 'font-sans text-base sm:text-2xl' : 'font-pixel text-sm sm:text-base'} font-bold text-[#1E3A2B] group-hover:text-[#B7791F] break-words leading-snug transition-colors`}>
                      {book.titleZh}
                    </h3>}
                    {book.secure && (
                      <div className="mt-2">
                        <span
                          className="inline-flex rounded-md bg-[#842018] px-2.5 py-1 text-xs font-bold text-white"
                          title="点击后自动解析并进入阅读"
                        >
                          🔒 含有敏感元素
                        </span>
                      </div>
                    )}
                    {book.category !== '插画集' && book.titleJp && (
                      <div className="text-xs font-retro-jp text-[#8C7A68] italic truncate">
                        {book.titleJp}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    aria-label={`分享《${book.titleZh}》`}
                    title={isIllustrationCategory ? '分享插画集卡片' : '分享本子卡片'}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleShareBook(book);
                    }}
                    className={`shrink-0 w-8 h-8 inline-flex items-center justify-center rounded-full ${isMangaVisible ? 'border-0' : 'border border-[#B7791F]'} bg-[#FFF8E8] text-[#9A6519] text-base leading-none shadow-xs active:scale-90`}
                  >
                    ↗
                  </button>
                </div>
                    <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3">
                                      {/* 内容预警：后台勾选并填写后展示，未填写时整块不渲染 */}
                {book.warning && (
                  <div className={`inline-flex max-w-full items-start gap-1.5 ${isMangaVisible ? 'bg-[#FEF3C7] border-[0.5px] border-[#F59E0B]' : 'bg-[#FDF0E3] border border-[#E8B04B]'} rounded-lg px-3 py-2`}>
                    <span className="shrink-0 text-xs leading-none mt-px">⚠</span>
                    <span className={`text-xs font-retro-jp break-words leading-snug ${isMangaVisible ? 'text-[#92400E]' : 'text-[#8A5A12]'}`}>
                      {book.warning}
                    </span>
                  </div>
                )}

                {/* 字段区：插画集只展示作者、文本；漫画本保留来源、汉化、嵌字 */}
                <div className={`${isMangaVisible ? 'flex flex-wrap items-baseline gap-x-3 gap-y-2 text-xs sm:text-base' : 'bg-[#FAF5E8] border border-[#EBE3D0] rounded-xs p-2.5 space-y-1.5 text-xs sm:text-[13px]'} font-retro-jp`}>
                  <div className={`flex items-baseline gap-1 ${isMangaVisible ? 'min-w-0' : 'items-start'}`}>
                    <span className={`font-bold shrink-0 ${isMangaVisible ? 'text-[#94A3B8]' : 'text-[#8C6B38] w-11 text-right'}`}>作者:</span>
                    <span className={`font-bold break-words ${isMangaVisible ? '' : 'flex-1'}`}>
                      <AuthorWithLink author={book.circle} customUrl={book.authorUrl} defaultColorClass={isMangaVisible ? 'text-[#E48600]' : 'text-[#3E342B]'} orangeColorClass={isMangaVisible ? 'text-[#E48600]' : 'text-[#D35400]'} showLinkArrow={isMangaBook} />
                    </span>
                  </div>

                  {book.category === '插画集' && (
                    <div className="flex items-start gap-1">
                      <span className={`font-bold shrink-0 ${isMangaVisible ? 'text-[#94A3B8]' : 'text-[#7A6958] w-11 text-right'}`}>文本:</span>
                      <span className="text-[#5B4636] flex-1 break-words whitespace-pre-wrap">{book.text || '—'}</span>
                    </div>
                  )}

                  {book.category !== '插画集' && book.source && (
                    <div className={`flex items-baseline gap-1 ${isMangaVisible ? '' : 'items-start'}`}>
                      <span className={`font-bold shrink-0 ${isMangaVisible ? 'text-[#94A3B8]' : 'text-[#7A6958] w-11 text-right'}`}>来源:</span>
                      <span className="text-[#5B4636] flex-1 break-words">{book.source}</span>
                    </div>
                  )}

                  {book.category !== '插画集' && isMangaVisible && (book.translator || book.typesetter) && (
                    <div className="flex w-full flex-wrap items-baseline gap-x-4 gap-y-1">
                      {book.translator && <span className="whitespace-nowrap text-[var(--green-12)]"><span className="text-[#94A3B8]">汉化:</span> <span className="font-semibold">{book.translator}</span></span>}
                      {book.typesetter && <span className="whitespace-nowrap text-[#4E376B]"><span className="text-[#94A3B8]">嵌字:</span> <span className="font-semibold">{book.typesetter}</span></span>}
                    </div>
                  )}

                  {book.category !== '插画集' && book.translator && !isMangaVisible && (
                    <div className="flex items-start gap-1">
                      <span className="font-bold text-[#27AE60] shrink-0 w-11 text-right">汉化:</span>
                      <span className="text-[#2D5A3A] flex-1 break-words">{book.translator}</span>
                    </div>
                  )}

                  {book.category !== '插画集' && book.typesetter && !isMangaVisible && (
                    <div className={`flex items-baseline gap-1 ${isMangaVisible ? 'w-full' : 'items-start'}`}>
                      <span className={`font-bold shrink-0 ${isMangaVisible ? 'text-[#94A3B8]' : 'text-[#6A4C93] w-11 text-right'}`}>嵌字:</span>
                      <span className="text-[#4E376B] flex-1 break-words">{book.typesetter}</span>
                    </div>
                  )}
                </div>

                    </div>
                  </div>
                  <div className="col-start-1 row-start-2 flex min-w-0 items-center justify-start border-t-[0.5px] border-[var(--gray-6)] pt-3">
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      aria-label={`打开《${book.titleZh}》评论区，共 ${commentCount} 条评论`}
                      title="打开评论区"
                      onClick={(event) => {
                        event.stopPropagation();
                        commentDialogTriggerRef.current = event.currentTarget;
                        setCommentBook(book);
                        soundManager.playBlip();
                      }}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-full px-2 text-xs text-[var(--gray-11)] transition-colors duration-150 ease-out hover:bg-[var(--gray-3)] hover:text-[var(--green-12)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--amber-8)]"
                    >
                      <MessageCircle size={14} aria-hidden="true" className="shrink-0 text-[var(--green-11)]" />
                      <span className="tabular-nums">{commentCount}</span>
                    </button>
                  </div>
                  <div className="col-start-2 row-start-2 flex min-w-0 items-center gap-2 border-t-[0.5px] border-[var(--gray-6)] pt-3">
                    <div className="flex min-w-0 flex-1 flex-nowrap gap-1 overflow-hidden">
                      {getDisplayBookTags(book).map((tag, tIdx) => (
                        <span
                          key={tIdx}
                          className={`comic-ink-tag shrink-0 whitespace-nowrap font-retro-jp text-xs ${
                            book.collectionId && tag === '合集' && tIdx === 0
                              ? 'is-collection'
                              : tag === '预警' || tag === '含R18' || /体型差|占有欲|伤痛/.test(tag)
                                ? 'is-warning'
                                : ''
                          }`}
                        >
                          {book.collectionId && tag === '合集' && tIdx === 0 ? '合集' : `#${tag}`}
                        </span>
                      ))}
                    </div>
                    <span className="ml-auto shrink-0 whitespace-nowrap font-sans text-base font-bold tabular-nums text-[#4B5563] sm:text-lg">{book.pages || 30}P</span>
                  </div>
                </>
              ) : (
                <div className="space-y-2">
                  {/* 漫画本敏感标记放在标题前，插画集继续显示分类标记。 */}
                <div className={`flex items-start justify-between gap-1.5 ${isMangaVisible ? 'self-start' : ''}`}>
                  <div className="min-w-0 flex-1">
                    {!isMangaBook && (
                      <div className="mb-1 flex items-center gap-1.5 flex-wrap">
                        <span className="font-pixel text-[10px] sm:text-xs px-2 py-0.5 bg-[#1E4334] text-[#F9E79F] rounded-xs font-bold whitespace-nowrap">
                          插画集
                        </span>
                        {book.pages && (
                          <span className="text-xs font-retro-jp text-[#8C7A68] whitespace-nowrap">
                            {book.pages}P
                          </span>
                        )}
                      </div>
                    )}
                    {book.secure && (
                      <div className="mb-1">
                        <span
                          className="font-pixel text-[10px] px-2 py-0.5 bg-[#842018] text-white rounded-xs font-bold whitespace-nowrap"
                          title="点击后自动解析并进入阅读"
                        >
                          🔒 含有敏感元素
                        </span>
                      </div>
                    )}
                    {book.category !== '插画集' && <h3 className="comic-title-font font-pixel text-sm sm:text-base font-bold text-[#1E3A2B] group-hover:text-[#B7791F] break-words leading-snug transition-colors">
                      {book.titleZh}
                    </h3>}
                    {book.category !== '插画集' && book.titleJp && (
                      <div className="text-xs font-retro-jp text-[#8C7A68] italic truncate">
                        {book.titleJp}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    aria-label={`分享《${book.titleZh}》`}
                    title={isIllustrationCategory ? '分享插画集卡片' : '分享本子卡片'}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleShareBook(book);
                    }}
                    className={`shrink-0 w-8 h-8 inline-flex items-center justify-center rounded-full ${isMangaVisible ? 'border-0' : 'border border-[#B7791F]'} bg-[#FFF8E8] text-[#9A6519] text-base leading-none shadow-xs active:scale-90`}
                  >
                    ↗
                  </button>
                </div>
                  {/* 封面图片展示区：插画集与漫画本共用 COS 映射，点击卡片进入长图阅读。 */}
                <div className={`relative w-full aspect-[2/3] ${isMangaVisible ? '' : 'bg-[#FAF5E8] border border-[#E0D5BE] group-hover:border-[#1E4334]'} rounded-xs overflow-hidden flex items-center justify-center transition-colors`}>
                  {book.secure ? (
                    // 敏感本：内页在 COS 上只有密文，读不到任何图片。
                    // 但后台可以「单独上传一张封面」——它不参与加密，落在 {目录}/cover.<ext>，
                    // 面向前台公开可读；有这张才显示封面，没有就退回冷色隔离占位。
                    book.coverFile && !failedCovers.has(book.id) ? (
                      <img
                        src={coverUrl}
                        alt={book.titleZh}
                        title="封面公开展示；点击后自动解析正文"
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                        onError={() => handleCoverError(book.id)}
                      />
                    ) : (
                      <div className={`flex flex-col p-3 text-center w-full h-full items-center justify-center ${isMangaVisible ? '' : 'bg-[#EDEFF2]'}`}>
                        <div className="text-3xl">🔒</div>
                        <div className="font-mono text-[10px] text-[#5F6368] mt-2 tracking-wide">RESOURCE ISOLATED</div>
                        <div className="font-pixel text-xs text-[#1E3A2B] mt-2 font-bold break-words">{book.titleZh}</div>
                        <div className="font-mono text-[9px] text-[#9AA0A6] mt-1 break-all px-1">
                          node://isolated/{book.id}
                        </div>
                        <div className="text-[10px] text-[#B7791F] mt-2">点击后自动解析</div>
                      </div>
                    )
                  ) : !failedCovers.has(book.id) ? (
                    <img
                      src={coverUrl}
                      alt={book.titleZh}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                      onError={() => handleCoverError(book.id)}
                    />
                  ) : (
                    <div className="flex flex-col p-2 text-center w-full h-full items-center justify-center">
                      <div className="text-2xl">{isIllustrationCategory ? '🎨' : '📖'}</div>
                      <div className="font-pixel text-xs text-[#1E4334] mt-1 font-bold">{book.titleZh}</div>
                      <div className="text-[10px] text-[#8C7A68] mt-0.5 font-mono">{book.bookFolder || book.id}/{book.coverFile || 'image01.webp'}</div>
                      <div className="text-[10px] text-[#B7791F] mt-0.5">{isIllustrationCategory ? '图片暂不可用' : '封面暂不可用'}</div>
                    </div>
                  )}
                </div>
                  <div className="space-y-2">
                                    {/* 内容预警：后台勾选并填写后展示，未填写时整块不渲染 */}
                {book.warning && (
                  <div className={`flex items-start gap-1.5 ${isMangaVisible ? 'bg-[#FEF3C7] border-[0.5px] border-[#F59E0B]' : 'bg-[#FDF0E3] border border-[#E8B04B]'} rounded-xs px-2.5 py-1.5`}>
                    <span className="shrink-0 text-xs leading-none mt-px">⚠</span>
                    <span className={`text-xs font-retro-jp break-words leading-snug ${isMangaVisible ? 'text-[#92400E]' : 'text-[#8A5A12]'}`}>
                      {book.warning}
                    </span>
                  </div>
                )}

                {/* 字段区：插画集只展示作者、文本；漫画本保留来源、汉化、嵌字 */}
                <div className={`${isMangaVisible ? 'bg-[#F8F5EC]' : 'bg-[#FAF5E8]'} ${isMangaVisible ? 'border-[0.5px] border-[#E8E1CE]' : 'border border-[#EBE3D0]'} rounded-xs p-2.5 space-y-1.5 text-xs sm:text-[13px] font-retro-jp`}>
                  <div className="flex items-start gap-1">
                    <span className="font-bold text-[#8C6B38] shrink-0 w-11 text-right">作者:</span>
                    <span className="font-bold flex-1 break-words">
                      <AuthorWithLink author={book.circle} customUrl={book.authorUrl} defaultColorClass="text-[#3E342B]" orangeColorClass={isMangaVisible ? 'text-[#E48600]' : 'text-[#D35400]'} showLinkArrow={isMangaBook} />
                    </span>
                  </div>

                  {book.category === '插画集' && (
                    <div className="flex items-start gap-1">
                      <span className="font-bold text-[#7A6958] shrink-0 w-11 text-right">文本:</span>
                      <span className="text-[#5B4636] flex-1 break-words whitespace-pre-wrap">{book.text || '—'}</span>
                    </div>
                  )}

                  {book.category !== '插画集' && book.source && (
                    <div className="flex items-start gap-1">
                      <span className="font-bold text-[#7A6958] shrink-0 w-11 text-right">来源:</span>
                      <span className="text-[#5B4636] flex-1 break-words">{book.source}</span>
                    </div>
                  )}

                  {book.category !== '插画集' && book.translator && (
                    <div className="flex items-start gap-1">
                      <span className="font-bold text-[#27AE60] shrink-0 w-11 text-right">汉化:</span>
                      <span className="text-[#2D5A3A] flex-1 break-words">{book.translator}</span>
                    </div>
                  )}

                  {book.category !== '插画集' && book.typesetter && (
                    <div className="flex items-start gap-1">
                      <span className="font-bold text-[#6A4C93] shrink-0 w-11 text-right">嵌字:</span>
                      <span className="text-[#4E376B] flex-1 break-words">{book.typesetter}</span>
                    </div>
                  )}
                </div>

                {/* 标签 tags 列表 */}
                <div className="flex flex-wrap gap-1">
                  {getDisplayBookTags(book).map((tag, tIdx) => (
                    <span
                      key={tIdx}
                      className={`font-retro-jp px-2 py-0.5 rounded-xs border-[0.5px] ${
                        book.collectionId && tag === '合集' && tIdx === 0
                          ? 'text-xs sm:text-[13px] bg-[var(--violet-3)] text-[var(--violet-11)] border-[var(--violet-8)]'
                          : `text-[10px] sm:text-[11px] ${
                              tag === '预警' || tag === '含R18' || /体型差|占有欲|伤痛/.test(tag)
                                ? isMangaVisible ? 'bg-[#FEF3C7] text-[#92400E] border-[#F59E0B]' : 'bg-[#FADBD8] text-[#C0392B] border-[#F1948A]'
                                : isMangaVisible ? 'bg-[#F0EDE4] text-[#5C5546] border-[#E8E1CE]' : 'bg-[#F4EEDF] text-[#7A6958] border-[#DECFA9]'
                            }`
                      }`}
                    >
                      {book.collectionId && tag === '合集' && tIdx === 0 ? '合集' : `#${tag}`}
                    </span>
                  ))}
                </div>
                {isMangaVisible && (
                  <div className="mt-auto flex items-center justify-between gap-2 border-t-[0.5px] border-[var(--gray-6)] pt-2 text-xs text-[var(--gray-11)]">
                    <span>{book.pages || 30} 页</span>
                    <span className="inline-flex items-center gap-1 tabular-nums" aria-label={`${commentCount} 条评论`}>
                      <MessageCircle size={14} aria-hidden="true" />
                      {commentCount} 条评论
                    </span>
                  </div>
                )}
                  </div>
                </div>
              )}

              {/* 底部信息：点赞是插画集卡片的主要互动，删除只对上传者显示。 */}
              <div className={`${isMangaVisible ? 'hidden' : 'pt-2.5 border-t border-dashed border-[#E0D5BE] flex items-center justify-between gap-2 text-xs font-retro-jp text-[#8C7A68]'}`}>
                {isIllustrationCategory ? (
                  <div className="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      aria-label={like.liked ? '取消点赞' : '点赞插画集'}
                      aria-pressed={like.liked}
                      aria-busy={pendingArtworkLikes.has(book.id)}
                      disabled={pendingArtworkLikes.has(book.id)}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleArtworkLike(book);
                      }}
                      className={`inline-flex min-h-11 items-center gap-2 rounded-sm border-2 px-3.5 font-bold transition-colors active:scale-95 disabled:cursor-wait disabled:opacity-60 ${like.liked ? 'border-[#C0392B] bg-[#FADBD8] text-[#A93226]' : 'border-[#B7791F] bg-[#FFF3CE] text-[#7A4E12] hover:bg-[#FADBD8] hover:text-[#A9321F]'}`}
                    >
                      <span aria-hidden="true" className="text-lg leading-none">{like.liked ? '♥' : '♡'}</span>
                      <span>{like.liked ? '已赞' : '点赞'}</span>
                      <span aria-label={`${like.likes} 个赞`} className="tabular-nums">{like.likes}</span>
                    </button>
                    {book.uid === profile?.uid && (
                      <button
                        type="button"
                        aria-label={`删除《${book.titleZh}》`}
                        disabled={pendingArtworkDeletes.has(book.id)}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleArtworkDelete(book);
                        }}
                        className="min-h-11 px-2 text-[#A8321E] underline decoration-dotted underline-offset-2 hover:text-[#7A1F1F] disabled:opacity-60"
                      >
                        {pendingArtworkDeletes.has(book.id) ? '删除中' : '删除'}
                      </button>
                    )}
                  </div>
                ) : (
                  <span>共 {book.pages || 30} 页</span>
                )}
              </div>
            </div>
          );
        })}
          </div>
          {visibleBookCount < sortedBooks.length && (
            <div ref={setLoadMoreElement} className="h-px w-full" aria-hidden="true" />
          )}
          {filteredBooks.length === 0 && (
            <div className="p-8 text-center bg-[#FFFEEF] border border-dashed border-[#D5C9AF] rounded-md text-xs font-retro-jp text-[#8C7A68]">
              没有检索到符合条件的{isIllustrationCategory ? '插画集' : '同人本'}，您可以清空搜索条件或调整分类～
            </div>
          )}
        </>
      )}
    </div>
  );
};
