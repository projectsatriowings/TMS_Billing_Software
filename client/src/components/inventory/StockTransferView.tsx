import React, { useState, useEffect, useMemo, useRef, useCallback, useContext } from 'react';
import { createPortal } from 'react-dom';
import {
  getStockTransfers,
  getNextStockTransferNumber,
  getBranchStock,
  getStockTransfer,
  createStockTransfer,
  dispatchStockTransfer,
  receiveStockTransfer,
  acceptStockTransfer,
  cancelStockTransfer,
  getStockTransferReceivePreview,
  api,
  type User,
  type TransferNewItem,
} from '../../api';
import { BranchContext } from '../../contexts/BranchContext';
import type {
  StockTransfer,
  StockTransferLine,
  StockTransferStatus,
  StockMove,
  Branch,
} from '../../../../shared/types';
import {
  PackageIcon,
  SearchIcon,
  Trash2Icon,
  CheckCircleIcon,
  AlertTriangleIcon,
  CalendarIcon,
  UserIcon,
  ArrowRightIcon,
  ArrowLeftIcon,
  FilterIcon,
  TruckIcon,
  FileTextIcon,
  ClockIcon,
  RefreshCwIcon,
  XIcon,
  PrinterIcon,
} from './InventoryIcons';
import './StockTransfer.css';

interface StockTransferViewProps {
  user: User;
  onNavigateToTab?: (tab: string) => void;
  showToast?: (msg: string, type?: 'info' | 'error' | 'success') => void;
  selectedBranch?: string;
  onReloadItems?: () => void;
}

export const StockTransferView: React.FC<StockTransferViewProps> = ({
  user,
  onNavigateToTab,
  showToast = (msg) => console.log(msg),
  selectedBranch,
  onReloadItems,
}) => {
  // Navigation / sub-views: 'list' | 'create_step1' | 'create_step2' | 'create_step3' | 'details'
  const [activeView, setActiveView] = useState<'list' | 'create_step1' | 'create_step2' | 'create_step3' | 'details'>('list');
  const [selectedTransferId, setSelectedTransferId] = useState<string | null>(null);

  // Branches list
  const [branches, setBranches] = useState<Branch[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);

  // Screen 1: Transfer List State
  const [transfers, setTransfers] = useState<StockTransfer[]>([]);
  const [totalTransfers, setTotalTransfers] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingList, setLoadingList] = useState(false);

  // Filters for Screen 1 (Date range only)
  const [filterFromDate, setFilterFromDate] = useState<string>('');
  const [filterToDate, setFilterToDate] = useState<string>('');
  const [submittingAcceptId, setSubmittingAcceptId] = useState<string | null>(null);
  // Mobile View Toggle: 'cards' | 'table'
  const [mobileTableView, setMobileTableView] = useState<'cards' | 'table'>('cards');

  // Screens 2, 3, 4: Creation Wizard State
  const [nextTransferNumber, setNextTransferNumber] = useState<string>('TRF-0001');
  const [wizardFromBranch, setWizardFromBranch] = useState<string>('');
  const [wizardToBranch, setWizardToBranch] = useState<string>('');
  const [wizardTransferDate, setWizardTransferDate] = useState<string>(
    new Date().toISOString().split('T')[0]
  );
  const [wizardNotes, setWizardNotes] = useState<string>('');
  const [wizardLines, setWizardLines] = useState<
    {
      /** Row key: the variant id for a size / colour, otherwise the product id. */
      lineKey: string;
      itemId: string;
      variantId?: string | null;
      name: string;
      sku: string;
      barcode?: string;
      unit: string;
      availableStockMilli: number;
      transferQty: number; // in normal unit (e.g. 20)
    }[]
  >([]);

  // Product search in Screen 3
  const [productSearchQuery, setProductSearchQuery] = useState('');
  const [wizardCategoryFilter, setWizardCategoryFilter] = useState('ALL');
  const [branchProducts, setBranchProducts] = useState<any[]>([]);
  const [loadingProducts, setLoadingProducts] = useState(false);
  const [showProductDropdown, setShowProductDropdown] = useState(false);

  // Screen 5 & 6: Transfer Details State
  const [detailedTransfer, setDetailedTransfer] = useState<StockTransfer | null>(null);
  const [detailedLines, setDetailedLines] = useState<StockTransferLine[]>([]);
  const [detailedMoves, setDetailedMoves] = useState<{ source: StockMove[]; destination: StockMove[] }>({
    source: [],
    destination: [],
  });
  const [detailedActivityLog, setDetailedActivityLog] = useState<any[]>([]);
  const [detailsTab, setDetailsTab] = useState<'items' | 'moves' | 'activity'>('items');
  const [loadingDetails, setLoadingDetails] = useState(false);

  // Receiving Modal State
  const [showReceiveModal, setShowReceiveModal] = useState(false);
  const [receiveLines, setReceiveLines] = useState<
    {
      lineId: string;
      itemName: string;

      dispatchedQty: number;
      receivedQty: number;
      unit: string;
      discrepancyReason: string;
    }[]
  >([]);
  const [submittingReceive, setSubmittingReceive] = useState(false);
  // Products / sizes that are new to the receiving branch (prices in rupees, editable before accepting)
  const [receiveNewItems, setReceiveNewItems] = useState<
    (TransferNewItem & { cost: string; price: string; mrp: string })[]
  >([]);
  const toRupeeInput = (minor: number | null | undefined) =>
    minor === null || minor === undefined ? '' : String(Number(minor) / 100);
  const loadReceiveNewItems = async (transferId: string): Promise<number> => {
    const preview = await getStockTransferReceivePreview(transferId);
    const items = (preview.newItems || []).map((n) => ({
      ...n,
      cost: toRupeeInput(n.costMinor),
      price: toRupeeInput(n.priceMinor),
      mrp: toRupeeInput(n.mrpMinor),
    }));
    setReceiveNewItems(items);
    return items.length;
  };

  // Dispatch confirmation modal
  const [showDispatchModal, setShowDispatchModal] = useState(false);
  const [submittingDispatch, setSubmittingDispatch] = useState(false);

  // Cancel confirmation modal
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [submittingCancel, setSubmittingCancel] = useState(false);

  // Submitting Creation
  const [submittingCreate, setSubmittingCreate] = useState(false);

  // Stable callback refs to prevent unnecessary re-fetches
  const showToastRef = useRef(showToast);
  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  const onReloadItemsRef = useRef(onReloadItems);
  useEffect(() => {
    onReloadItemsRef.current = onReloadItems;
  }, [onReloadItems]);

  // Request deduplication, cancellation & sequence tracking refs
  const fetchSeqRef = useRef(0);
  const inFlightKeyRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const hasLoadedBranchRef = useRef<string | null>(null);
  const prevBranchKeyRef = useRef<string>('');

  // Clean up any pending network request on unmount
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  // Load branches on mount
  useEffect(() => {
    loadBranches();
  }, []);

  const branchCtx = useContext(BranchContext);
  const isSuperAdmin = Boolean(
    user && (user.role === 'owner' || user.role === 'admin' || String(user.role).toUpperCase() === 'SUPER_ADMIN')
  );
  const isStoreManager = Boolean(user && (user.role === 'manager' || user.role === 'store_manager'));

  // Stable active branch key (primitive string) to avoid re-renders on object changes
  const activeBranchKey = useMemo(() => {
    if (!isSuperAdmin) {
      return (user?.branchId || user?.assignedLocation || 'MAIN').trim();
    }
    const currentScope = (branchCtx?.selectedBranch || selectedBranch || '').trim();
    const isAll = !currentScope || currentScope.toLowerCase() === 'all';
    if (!isAll) {
      return currentScope;
    }
    return (
      branchCtx?.activeBranch?.code ||
      branchCtx?.selectedBranchCode ||
      (branches[0] ? branches[0].code : 'MAIN')
    ).trim();
  }, [
    isSuperAdmin,
    user?.branchId,
    user?.assignedLocation,
    branchCtx?.selectedBranch,
    selectedBranch,
    branchCtx?.activeBranch?.code,
    branchCtx?.selectedBranchCode,
    branches,
  ]);

  const currentBranchObj = useMemo(() => {
    const list = branches.length > 0 ? branches : (branchCtx?.branches || []);
    if (!isSuperAdmin) {
      const assigned = (user?.branchId || user?.assignedLocation || 'MAIN').trim();
      return (
        list.find((b) => b.id === assigned || (b.code && b.code.toUpperCase() === assigned.toUpperCase())) ||
        branchCtx?.activeBranch ||
        null
      );
    }
    const currentScope = (branchCtx?.selectedBranch || selectedBranch || '').trim();
    const isAll = !currentScope || currentScope.toLowerCase() === 'all';
    if (!isAll) {
      const match = list.find(
        (b) => b.id === currentScope || (b.code && b.code.toUpperCase() === currentScope.toUpperCase())
      );
      if (match) return match;
    }
    return branchCtx?.activeBranch || list[0] || null;
  }, [
    branches,
    branchCtx?.branches,
    selectedBranch,
    user?.branchId,
    user?.assignedLocation,
    isSuperAdmin,
    branchCtx?.selectedBranch,
    branchCtx?.activeBranch,
  ]);

  const checkIsSourceBranch = useCallback(
    (trf: StockTransfer | null | undefined) => {
      if (!trf) return false;
      if (user?.id && trf.requestedBy === user.id) return true;
      if (user?.name != null && trf.requestedByName != null && user.name.trim().toLowerCase() === trf.requestedByName.trim().toLowerCase()) return true;
      if (user?.username != null && trf.requestedByName != null && user.username.trim().toLowerCase() === trf.requestedByName.trim().toLowerCase()) return true;

      const candidates = new Set<string>();
      if (user?.branchId) {
        candidates.add(user.branchId.toLowerCase());
      } else if (user?.assignedLocation) {
        candidates.add(user.assignedLocation.toLowerCase());
      }
      if (branchCtx?.selectedBranch && branchCtx.selectedBranch.toLowerCase() !== 'all') {
        candidates.add(branchCtx.selectedBranch.toLowerCase());
      }
      if (branchCtx?.selectedBranchCode && branchCtx.selectedBranchCode.toLowerCase() !== 'all') {
        candidates.add(branchCtx.selectedBranchCode.toLowerCase());
      }
      if (currentBranchObj?.id) candidates.add(currentBranchObj.id.toLowerCase());
      if (currentBranchObj?.code) candidates.add(currentBranchObj.code.toLowerCase());
      if (currentBranchObj?.name) candidates.add(currentBranchObj.name.toLowerCase());

      const list = branches.length > 0 ? branches : (branchCtx?.branches || []);
      for (const b of list) {
        if (candidates.has(b.id.toLowerCase()) || candidates.has(b.code.toLowerCase()) || (b.name && candidates.has(b.name.toLowerCase()))) {
          candidates.add(b.id.toLowerCase());
          candidates.add(b.code.toLowerCase());
          if (b.name) candidates.add(b.name.toLowerCase());
        }
      }

      const fromB = (trf.fromBranch || '').toLowerCase();
      const fromN = (trf.fromBranchName || '').toLowerCase();

      return Boolean((fromB && candidates.has(fromB)) || (fromN && candidates.has(fromN)));
    },
    [currentBranchObj, user, branchCtx, branches]
  );

  const checkIsDestinationBranch = useCallback(
    (trf: StockTransfer | null | undefined) => {
      if (!trf) return false;
      // The sending branch / creator can NEVER be the destination branch
      if (checkIsSourceBranch(trf)) return false;
      if (user?.id && trf.requestedBy === user.id) return false;
      if (user?.name != null && trf.requestedByName != null && user.name.trim().toLowerCase() === trf.requestedByName.trim().toLowerCase()) return false;
      if (user?.username != null && trf.requestedByName != null && user.username.trim().toLowerCase() === trf.requestedByName.trim().toLowerCase()) return false;

      const candidates = new Set<string>();
      if (user?.branchId) {
        candidates.add(user.branchId.toLowerCase());
      } else if (user?.assignedLocation) {
        candidates.add(user.assignedLocation.toLowerCase());
      }
      if (branchCtx?.selectedBranch && branchCtx.selectedBranch.toLowerCase() !== 'all') {
        candidates.add(branchCtx.selectedBranch.toLowerCase());
      }
      if (branchCtx?.selectedBranchCode && branchCtx.selectedBranchCode.toLowerCase() !== 'all') {
        candidates.add(branchCtx.selectedBranchCode.toLowerCase());
      }
      if (currentBranchObj?.id) candidates.add(currentBranchObj.id.toLowerCase());
      if (currentBranchObj?.code) candidates.add(currentBranchObj.code.toLowerCase());
      if (currentBranchObj?.name) candidates.add(currentBranchObj.name.toLowerCase());

      const list = branches.length > 0 ? branches : (branchCtx?.branches || []);
      for (const b of list) {
        if (candidates.has(b.id.toLowerCase()) || candidates.has(b.code.toLowerCase()) || (b.name && candidates.has(b.name.toLowerCase()))) {
          candidates.add(b.id.toLowerCase());
          candidates.add(b.code.toLowerCase());
          if (b.name) candidates.add(b.name.toLowerCase());
        }
      }

      const toB = (trf.toBranch || '').toLowerCase();
      const toN = (trf.toBranchName || '').toLowerCase();

      return Boolean((toB && candidates.has(toB)) || (toN && candidates.has(toN)));
    },
    [currentBranchObj, user, branchCtx, branches, checkIsSourceBranch]
  );

  const loadBranches = async () => {
    try {
      setLoadingBranches(true);
      const res = await api<{ branches: Branch[] }>('/api/branches?for=transfer_destinations');
      const bList = res.branches || [];
      setBranches(bList);
    } catch (err: any) {
      showToastRef.current(err.message || 'Failed to load branches', 'error');
    } finally {
      setLoadingBranches(false);
    }
  };

  // Keep wizard source branch in sync when the branch actually changes
  useEffect(() => {
    if (!activeBranchKey) return;
    if (prevBranchKeyRef.current && prevBranchKeyRef.current !== activeBranchKey) {
      // User switched branch
      setCurrentPage(1);
      setTransfers([]); // Prevent displaying previous branch's records
      setInitialLoading(true);
      if (currentBranchObj) {
        setWizardFromBranch(currentBranchObj.code);
        const list = branches.length > 0 ? branches : (branchCtx?.branches || []);
        const other = list.find((b) => b.code !== currentBranchObj.code && b.id !== currentBranchObj.id)?.code || '';
        setWizardToBranch(other);
      }
    } else if (!prevBranchKeyRef.current && currentBranchObj) {
      setWizardFromBranch(currentBranchObj.code);
      const list = branches.length > 0 ? branches : (branchCtx?.branches || []);
      const other = list.find((b) => b.code !== currentBranchObj.code && b.id !== currentBranchObj.id)?.code || '';
      setWizardToBranch(other);
    }
    prevBranchKeyRef.current = activeBranchKey;
  }, [activeBranchKey, currentBranchObj, branches, branchCtx?.branches]);

  const loadTransfersList = useCallback(
    async (options?: { isRefresh?: boolean; forceInitialLoading?: boolean }) => {
      const branchToQuery = currentBranchObj?.code || currentBranchObj?.id || activeBranchKey;
      if (!branchToQuery) return;

      const isRefresh = Boolean(options?.isRefresh);
      const queryKey = `${branchToQuery}|${filterFromDate}|${filterToDate}|${currentPage}`;

      // Prevent duplicate identical request if already in-flight (unless user clicked Refresh)
      if (!isRefresh && inFlightKeyRef.current === queryKey) {
        return;
      }

      // Abort previous in-flight request to prevent race conditions
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const abortCtrl = new AbortController();
      abortControllerRef.current = abortCtrl;

      const currentSeq = ++fetchSeqRef.current;
      inFlightKeyRef.current = queryKey;

      const isNewBranch = hasLoadedBranchRef.current !== branchToQuery;
      if (isNewBranch || options?.forceInitialLoading) {
        setInitialLoading(true);
      }
      setLoadingList(true);

      try {
        const res = await getStockTransfers({
          branch: branchToQuery,
          from: filterFromDate || undefined,
          to: filterToDate || undefined,
          page: currentPage,
          limit: 10,
        });

        // Ensure this response is the latest one requested
        if (currentSeq !== fetchSeqRef.current) return;

        setTransfers(res.transfers || []);
        setTotalTransfers(res.total || 0);
        setTotalPages(res.totalPages || 1);
        hasLoadedBranchRef.current = branchToQuery;
        setInitialLoading(false);
      } catch (err: any) {
        if (err.name === 'AbortError' || abortCtrl.signal.aborted) {
          return;
        }
        if (currentSeq === fetchSeqRef.current) {
          setInitialLoading(false);
          showToastRef.current(err.message || 'Failed to load transfers', 'error');
        }
      } finally {
        if (currentSeq === fetchSeqRef.current) {
          setLoadingList(false);
          inFlightKeyRef.current = null;
        }
      }
    },
    [activeBranchKey, currentBranchObj?.code, currentBranchObj?.id, filterFromDate, filterToDate, currentPage]
  );

  // Load Transfers List only when view, branch, date filters, or page changes
  useEffect(() => {
    if (activeView === 'list' && activeBranchKey) {
      loadTransfersList();
    }
  }, [activeView, activeBranchKey, filterFromDate, filterToDate, currentPage, loadTransfersList]);

  // Direct accept handler
  const handleDirectAccept = async (id: string) => {
    try {
      setSubmittingAcceptId(id);
      // Products / sizes new to this branch need confirmation (new barcodes, prices, categories)
      const preview = await getStockTransferReceivePreview(id);
      if ((preview.newItems || []).length > 0) {
        await handleDirectReceive(id);
        return;
      }
      const res = await acceptStockTransfer(id);
      showToastRef.current(res.message || 'Transfer accepted successfully! Stock updated for both branches.', 'success');
      onReloadItemsRef.current?.();
      if (activeView === 'details') {
        handleViewTransferDetails(id);
      } else {
        await loadTransfersList({ isRefresh: true });
      }
    } catch (err: any) {
      if (err?.code === 'NEW_ITEMS_CONFIRMATION_REQUIRED') {
        // Something is new to this branch: open the receive screen to confirm barcodes and prices
        await handleDirectReceive(id);
        return;
      }
      showToastRef.current(err.message || 'Failed to accept transfer', 'error');
    } finally {
      setSubmittingAcceptId(null);
    }
  };

  const searchSeqRef = useRef(0);

  // Source branch switching handler
  const handleSourceBranchChange = (newFrom: string) => {
    setWizardFromBranch(newFrom);
    setWizardLines([]);
    setProductSearchQuery('');
    setBranchProducts([]);
    setShowProductDropdown(false);
    if (wizardToBranch === newFrom) {
      const other = branches.find((b) => b.code !== newFrom)?.code || '';
      setWizardToBranch(other);
    }
  };

  // Fetch next transfer number when entering Screen 2
  const handleStartCreateTransfer = async () => {
    const srcBranch = currentBranchObj?.code || currentBranchObj?.id || 'MAIN';
    setWizardFromBranch(srcBranch);
    const dest = branches.find((b) => b.code !== srcBranch && b.id !== currentBranchObj?.id)?.code || '';
    setWizardToBranch(dest);
    try {
      const res = await getNextStockTransferNumber(srcBranch);
      setNextTransferNumber(res.nextTransferNumber || 'TRF-0001');
    } catch {
      setNextTransferNumber('TRF-0001');
    }
    setWizardLines([]);
    setWizardNotes('');
    setProductSearchQuery('');
    setWizardCategoryFilter('ALL');
    setBranchProducts([]);
    setShowProductDropdown(false);
    setWizardTransferDate(new Date().toISOString().split('T')[0]);
    setActiveView('create_step1');
  };

  // Load branch stock when on Screen 3
  useEffect(() => {
    if (activeView === 'create_step2' && wizardFromBranch) {
      loadSourceBranchProducts();
    }
  }, [activeView, wizardFromBranch, productSearchQuery, wizardCategoryFilter]);

  const loadSourceBranchProducts = async () => {
    if (!wizardFromBranch) return;
    const currentSeq = ++searchSeqRef.current;
    try {
      setLoadingProducts(true);
      const res = await getBranchStock(wizardFromBranch, productSearchQuery.trim(), 100, wizardCategoryFilter);
      if (searchSeqRef.current === currentSeq) {
        const raw = res.items || [];
        const seen = new Set<string>();
        const deduplicated: typeof raw = [];
        for (const p of raw) {
          const key = (p.sku ? `sku:${String(p.sku).trim().toUpperCase()}` : (p.barcode ? `bc:${String(p.barcode).trim()}` : `name:${String(p.name).trim().toLowerCase()}`));
          if (!seen.has(key)) {
            seen.add(key);
            deduplicated.push(p);
          }
        }
        setBranchProducts(deduplicated);
      }
    } catch (err: any) {
      if (searchSeqRef.current === currentSeq) {
        console.error(err);
        setBranchProducts([]);
      }
    } finally {
      if (searchSeqRef.current === currentSeq) {
        setLoadingProducts(false);
      }
    }
  };

  const wizardCategories = useMemo(() => {
    const cats = new Set<string>();
    for (const p of branchProducts) {
      if (p.category && String(p.category).trim()) {
        cats.add(String(p.category).trim());
      }
    }
    return Array.from(cats).sort();
  }, [branchProducts]);

  // Load details for Screen 5 & 6
  const handleViewTransferDetails = async (id: string) => {
    setSelectedTransferId(id);
    setActiveView('details');
    setDetailsTab('items');
    try {
      setLoadingDetails(true);
      const res = await getStockTransfer(id);
      setDetailedTransfer(res.transfer);
      setDetailedLines(res.lines || []);
      setDetailedMoves(res.stockMoves || { source: [], destination: [] });
      setDetailedActivityLog(res.activityLog || []);
    } catch (err: any) {
      showToast(err.message || 'Failed to load transfer details', 'error');
    } finally {
      setLoadingDetails(false);
    }
  };

  // Direct receive action from list
  const handleDirectReceive = async (id: string) => {
    setSelectedTransferId(id);
    setActiveView('details');
    setDetailsTab('items');
    try {
      setLoadingDetails(true);
      const res = await getStockTransfer(id);
      setDetailedTransfer(res.transfer);
      setDetailedLines(res.lines || []);
      setDetailedMoves(res.stockMoves || { source: [], destination: [] });
      setDetailedActivityLog(res.activityLog || []);

      if (res.lines && res.lines.length > 0) {
        await loadReceiveNewItems(id);
        setReceiveLines(
          res.lines.map((l: any) => ({
            lineId: l.id,
            itemName: l.itemName || 'Product',
            dispatchedQty: l.qtyMilli / 1000,
            receivedQty: l.receivedQtyMilli > 0 ? l.receivedQtyMilli / 1000 : l.qtyMilli / 1000,
            unit: l.unit || 'pcs',
            discrepancyReason: l.discrepancyReason || '',
          }))
        );
        setShowReceiveModal(true);
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to open transfer for receiving', 'error');
    } finally {
      setLoadingDetails(false);
    }
  };

  // Screen 2: Proceed to Add Products
  const handleStep1Next = () => {
    if (!wizardFromBranch) {
      showToast('Please select a source branch (From Branch).', 'error');
      return;
    }
    if (!wizardToBranch) {
      showToast('Please select a destination branch (To Branch).', 'error');
      return;
    }
    if (wizardFromBranch === wizardToBranch) {
      showToast('Source and Destination branches cannot be the same. Please choose different branches.', 'error');
      return;
    }
    setProductSearchQuery('');
    setBranchProducts([]);
    setShowProductDropdown(false);
    setActiveView('create_step2');
  };

  // Screen 3: Add product to transfer list
  const handleAddProductToTransfer = (prod: any) => {
    const lineKey: string = prod.variantId || prod.id;
    const isAlreadyAdded = wizardLines.some((l) => l.lineKey === lineKey);
    if (isAlreadyAdded) {
      showToast(`"${prod.name}" is already in the transfer list. Adjust its quantity below.`, 'info');
      setShowProductDropdown(false);
      return;
    }

    const available = Number(prod.availableStockMilli || 0);
    if (available <= 0) {
      showToast(`"${prod.name}" has 0 stock at ${wizardFromBranch}. Cannot transfer out of stock items.`, 'error');
      return;
    }

    // Default transfer qty: 1 unit or available
    const initialQty = Math.min(1, available / 1000);
    setWizardLines((prev) => [
      ...prev,
      {
        lineKey,
        itemId: prod.id,
        variantId: prod.variantId || null,
        name: prod.name,
        sku: prod.sku || 'SKU-GEN',
        barcode: prod.barcode || '',
        unit: prod.unit || 'pcs',
        availableStockMilli: available,
        transferQty: initialQty,
      },
    ]);
    setShowProductDropdown(false);
    setProductSearchQuery('');
  };

  // Screen 3: Update qty for line
  const handleUpdateLineQty = (lineKey: string, newQty: number) => {
    setWizardLines((prev) =>
      prev.map((l) => {
        if (l.lineKey !== lineKey) return l;
        return {
          ...l,
          transferQty: isNaN(newQty) ? 0 : newQty,
        };
      })
    );
  };

  // Screen 3: Remove line
  const handleRemoveLine = (lineKey: string) => {
    setWizardLines((prev) => prev.filter((l) => l.lineKey !== lineKey));
  };

  // Screen 3: Proceed to Review
  const handleStep2Next = () => {
    if (wizardLines.length === 0) {
      showToast('Please add at least one product to the stock transfer.', 'error');
      return;
    }
    for (const l of wizardLines) {
      if (l.transferQty <= 0) {
        showToast(`Quantity for "${l.name}" must be greater than 0.`, 'error');
        return;
      }
      const maxAllowed = l.availableStockMilli / 1000;
      if (l.transferQty > maxAllowed) {
        showToast(
          `Quantity for "${l.name}" (${l.transferQty}) exceeds available stock (${maxAllowed}) at ${wizardFromBranch}.`,
          'error'
        );
        return;
      }
    }
    setActiveView('create_step3');
  };

  // Screen 4: Confirm and save transfer
  const handleConfirmTransfer = async () => {
    try {
      setSubmittingCreate(true);
      const res = await createStockTransfer({
        fromBranch: wizardFromBranch,
        toBranch: wizardToBranch,
        transferDate: wizardTransferDate,
        notes: wizardNotes || undefined,
        lines: wizardLines.map((l) => ({
          itemId: l.itemId,
          variantId: l.variantId || null,
          qtyMilli: Math.round(l.transferQty * 1000),
          unit: l.unit,
        })),
      });

      showToast(res.message || 'Transfer created successfully!', 'success');
      // View newly created transfer
      handleViewTransferDetails(res.transferId);
    } catch (err: any) {
      showToast(err.message || 'Failed to create transfer', 'error');
    } finally {
      setSubmittingCreate(false);
    }
  };

  // Screen 5: Dispatch Action
  const handleConfirmDispatch = async () => {
    if (!detailedTransfer) return;
    try {
      setSubmittingDispatch(true);
      const res = await dispatchStockTransfer(detailedTransfer.id);
      showToast(res.message || 'Transfer dispatched successfully!', 'success');
      setShowDispatchModal(false);
      onReloadItems?.();
      handleViewTransferDetails(detailedTransfer.id);
    } catch (err: any) {
      showToast(err.message || 'Failed to dispatch transfer', 'error');
    } finally {
      setSubmittingDispatch(false);
    }
  };

  // Screen 5: Open Receiving Modal
  const handleOpenReceiveModal = async () => {
    if (!detailedLines || !detailedTransfer) return;
    try {
      await loadReceiveNewItems(detailedTransfer.id);
    } catch (err: any) {
      showToast(err.message || 'Failed to check products for this branch', 'error');
      return;
    }
    setReceiveLines(
      detailedLines.map((l) => ({
        lineId: l.id,
        itemName: l.itemName || 'Product',
        dispatchedQty: l.qtyMilli / 1000,
        receivedQty: l.receivedQtyMilli > 0 ? l.receivedQtyMilli / 1000 : l.qtyMilli / 1000,
        unit: l.unit || 'pcs',
        discrepancyReason: l.discrepancyReason || '',
      }))
    );
    setShowReceiveModal(true);
  };

  // Screen 5: Submit Receipt
  const handleSubmitReceipt = async () => {
    if (!detailedTransfer) return;
    try {
      // Validate shortages have reasons
      for (const line of receiveLines) {
        if (line.receivedQty < 0) {
          showToast(`Received quantity cannot be negative for ${line.itemName}.`, 'error');
          return;
        }
        if (line.receivedQty > line.dispatchedQty) {
          showToast(
            `Received quantity cannot exceed dispatched quantity (${line.dispatchedQty}) for ${line.itemName}.`,
            'error'
          );
          return;
        }
        if (line.receivedQty < line.dispatchedQty && !line.discrepancyReason.trim()) {
          showToast(
            `Please specify a shortage reason for "${line.itemName}" (${line.dispatchedQty - line.receivedQty} ${line.unit} missing).`,
            'error'
          );
          return;
        }
      }

      const toMinor = (v: string) => Math.round(parseFloat(v) * 100);
      const newItemsPayload: { lineId: string; costMinor?: number; priceMinor?: number; mrpMinor?: number | null }[] = [];
      for (const n of receiveNewItems) {
        const cost = n.cost.trim();
        const price = n.price.trim();
        const mrp = n.mrp.trim();
        if (!price || !Number.isFinite(parseFloat(price)) || parseFloat(price) < 0) {
          showToast(`Please enter a valid selling price for "${n.itemName}".`, 'error');
          return;
        }
        if ((cost && (!Number.isFinite(parseFloat(cost)) || parseFloat(cost) < 0)) || (mrp && (!Number.isFinite(parseFloat(mrp)) || parseFloat(mrp) < 0))) {
          showToast(`Prices for "${n.itemName}" must be valid amounts.`, 'error');
          return;
        }
        newItemsPayload.push({
          lineId: n.lineId,
          costMinor: cost ? toMinor(cost) : 0,
          priceMinor: toMinor(price),
          mrpMinor: mrp ? toMinor(mrp) : null,
        });
      }

      setSubmittingReceive(true);
      const res = await receiveStockTransfer(detailedTransfer.id, {
        lines: receiveLines.map((l) => ({
          lineId: l.lineId,
          receivedQty: l.receivedQty,
          discrepancyReason: l.discrepancyReason.trim() || undefined,
        })),
        newItems: newItemsPayload,
      });

      showToast(
        newItemsPayload.length > 0
          ? `${res.message || 'Transfer received.'} ${newItemsPayload.length} new product(s) created with new barcodes — print their labels from Products → Bulk Print Labels.`
          : (res.message || 'Transfer received successfully!'),
        'success'
      );
      setShowReceiveModal(false);
      onReloadItems?.();
      handleViewTransferDetails(detailedTransfer.id);
    } catch (err: any) {
      if (err?.code === 'NEW_ITEMS_CONFIRMATION_REQUIRED' && detailedTransfer) {
        // The branch's products changed since the screen opened: reload the new-products list
        await loadReceiveNewItems(detailedTransfer.id).catch(() => {});
        showToast('Some products are new to this store. Please check the prices below and confirm again.', 'info');
        return;
      }
      showToast(err.message || 'Failed to receive transfer', 'error');
    } finally {
      setSubmittingReceive(false);
    }
  };

  // Screen 5: Cancel Transfer
  const handleOpenCancelModal = () => {
    if (!detailedTransfer) return;
    setShowCancelModal(true);
  };

  const handleConfirmCancelTransfer = async () => {
    if (!detailedTransfer || submittingCancel) return;
    setSubmittingCancel(true);
    try {
      const res = await cancelStockTransfer(detailedTransfer.id, 'Cancelled from management console');
      showToast(res.message || 'Stock transfer cancelled successfully', 'success');
      setShowCancelModal(false);
      onReloadItems?.();
      handleViewTransferDetails(detailedTransfer.id);
    } catch (err: any) {
      showToast(err.message || 'Failed to cancel transfer', 'error');
    } finally {
      setSubmittingCancel(false);
    }
  };

  // Print Transfer Note
  const handlePrintTransferNote = () => {
    window.print();
  };

  // Helper for Status Badge Styling
  const renderStatusBadge = (status: StockTransferStatus) => {
    switch (status) {
      case 'completed':
      case 'received':
        return (
          <span
            style={{
              background: '#dcfce7',
              color: '#15803d',
              border: '1px solid #bbf7d0',
              padding: '0.25rem 0.65rem',
              borderRadius: '9999px',
              fontSize: '0.78rem',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            ● Completed
          </span>
        );
      case 'in_transit':
        return (
          <span
            style={{
              background: '#dbeafe',
              color: '#1d4ed8',
              border: '1px solid #bfdbfe',
              padding: '0.25rem 0.65rem',
              borderRadius: '9999px',
              fontSize: '0.78rem',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            ● In Transit
          </span>
        );
      case 'partially_received':
        return (
          <span
            style={{
              background: '#fef3c7',
              color: '#b45309',
              border: '1px solid #fde68a',
              padding: '0.25rem 0.65rem',
              borderRadius: '9999px',
              fontSize: '0.78rem',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            ● Partially Received
          </span>
        );
      case 'cancelled':
      case 'rejected':
        return (
          <span
            style={{
              background: '#fee2e2',
              color: '#b91c1c',
              border: '1px solid #fecaca',
              padding: '0.25rem 0.65rem',
              borderRadius: '9999px',
              fontSize: '0.78rem',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            ● {status === 'cancelled' ? 'Cancelled' : 'Rejected'}
          </span>
        );
      case 'draft':
      case 'requested':
      case 'approved':
      default:
        return (
          <span
            style={{
              background: '#fef3c7',
              color: '#b45309',
              border: '1px solid #fde68a',
              padding: '0.25rem 0.65rem',
              borderRadius: '9999px',
              fontSize: '0.78rem',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            ● Pending
          </span>
        );
    }
  };

  // Reusable Action Buttons for both Desktop Table and Mobile Cards
  const renderActionButtons = (trf: StockTransfer, isMobileCard = false) => {
    const isPending = ['draft', 'requested', 'approved', 'pending'].includes(trf.status);
    const isDestOnly =
      !isSuperAdmin &&
      checkIsDestinationBranch(trf) &&
      !checkIsSourceBranch(trf) &&
      trf.requestedBy !== user?.id;
    const canDispatchTrf = isPending && !isDestOnly;

    const isTrfSending =
      checkIsSourceBranch(trf) ||
      (Boolean(user?.id) && trf.requestedBy === user?.id) ||
      (trf.requestedByName != null && user?.name != null && user.name.trim().toLowerCase() === trf.requestedByName.trim().toLowerCase()) ||
      (trf.requestedByName != null && user?.username != null && user.username.trim().toLowerCase() === trf.requestedByName.trim().toLowerCase());
    const canReceiveTrf = trf.status === 'in_transit' && !isTrfSending && (checkIsDestinationBranch(trf) || isSuperAdmin);

    return (
      <div className={`stock-transfer-actions-group ${isMobileCard ? 'mobile-card-actions' : ''}`}>
        <button
          type="button"
          onClick={() => handleViewTransferDetails(trf.id)}
          className="stock-transfer-action-btn view-btn"
          title="View transfer details"
        >
          {isMobileCard ? 'View Details' : 'View'}
        </button>

        {canDispatchTrf && (
          <button
            type="button"
            className="stock-transfer-action-btn dispatch-btn"
            onClick={() => {
              handleViewTransferDetails(trf.id);
              setShowDispatchModal(true);
            }}
            title="Dispatch stock transfer"
            style={{
              background: isStoreManager
                ? 'linear-gradient(135deg, #7A475B 0%, #653B4B 100%)'
                : isSuperAdmin
                ? '#49364A'
                : 'linear-gradient(135deg, #4f46e5 0%, #4338ca 100%)',
              color: '#ffffff',
              boxShadow: isStoreManager
                ? '0 2px 6px rgba(101, 59, 75, 0.3)'
                : isSuperAdmin
                ? '0 2px 6px rgba(73, 54, 74, 0.35)'
                : '0 2px 6px rgba(79, 70, 229, 0.3)',
            }}
          >
            <TruckIcon size={13} /> <span>Dispatch</span>
          </button>
        )}

        {canReceiveTrf && (
          <button
            type="button"
            className="stock-transfer-action-btn receive-btn"
            onClick={() => handleDirectAccept(trf.id)}
            disabled={submittingAcceptId === trf.id}
            title="Receive and credit stock into inventory"
          >
            <CheckCircleIcon size={13} />
            <span>{submittingAcceptId === trf.id ? 'Receiving...' : 'Receive Stock'}</span>
          </button>
        )}
      </div>
    );
  };

  const renderCreateStepper = (currentStep: 1 | 2 | 3) => {
    const steps = [
      { step: 1, title: 'Transfer Details', subtitle: 'Source & destination' },
      { step: 2, title: 'Add Items', subtitle: 'Quantities & stock' },
      { step: 3, title: 'Review & Confirm', subtitle: 'Summary & dispatch' },
    ];
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: '2rem',
          paddingBottom: '1.25rem',
          borderBottom: '1px solid #f1f5f9',
        }}
      >
        {steps.map((s, idx) => {
          const isDone = s.step < currentStep;
          const isActive = s.step === currentStep;
          return (
            <React.Fragment key={s.step}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.75rem',
                  cursor: isDone ? 'pointer' : 'default',
                  opacity: isActive || isDone ? 1 : 0.6,
                }}
                onClick={() => {
                  if (isDone) {
                    if (s.step === 1) setActiveView('create_step1');
                    if (s.step === 2) setActiveView('create_step2');
                  }
                }}
              >
                <div
                  style={{
                    width: '32px',
                    height: '32px',
                    borderRadius: '50%',
                    background: isDone
                      ? '#16a34a'
                      : isActive
                      ? isStoreManager
                        ? '#653B4B'
                        : isSuperAdmin
                        ? '#49364A'
                        : '#6366f1'
                      : '#f1f5f9',
                    color: isDone || isActive ? '#ffffff' : '#64748b',
                    border: isActive
                      ? isStoreManager
                        ? '2px solid #8C5E70'
                        : isSuperAdmin
                        ? '2px solid #604B61'
                        : '2px solid #818cf8'
                      : isDone
                      ? 'none'
                      : '1px solid #cbd5e1',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 700,
                    fontSize: '0.85rem',
                    flexShrink: 0,
                    boxShadow: isActive ? '0 2px 8px rgba(99, 102, 241, 0.3)' : 'none',
                  }}
                >
                  {isDone ? '✓' : s.step}
                </div>
                <div>
                  <div
                    style={{
                      fontSize: '0.86rem',
                      fontWeight: isActive ? 700 : 600,
                      color: isActive ? '#0f172a' : isDone ? '#16a34a' : '#64748b',
                    }}
                  >
                    {s.title}
                  </div>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>{s.subtitle}</div>
                </div>
              </div>

              {idx < steps.length - 1 && (
                <div
                  style={{
                    flex: 1,
                    height: '2px',
                    margin: '0 1rem',
                    background: isDone ? '#16a34a' : '#e2e8f0',
                  }}
                />
              )}
            </React.Fragment>
          );
        })}
      </div>
    );
  };

  return (
    <div
      className="stock-transfer-module"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '1.5rem',
        padding: '0 0 2rem 0',
      }}
    >
      {/* =========================================================================
          SCREEN 1: STOCK TRANSFER – TRANSFER LIST
          ========================================================================= */}
      {activeView === 'list' && (
        <div className="stock-transfer-list-view">
          {/* Top Actions Row between Top App Bar and the Card */}
          <div className="stock-transfer-actions-row">
            <button
              type="button"
              onClick={() => loadTransfersList({ isRefresh: true })}
              disabled={loadingList}
              title="Refresh transfer list"
              className="stock-transfer-btn-refresh"
            >
              <RefreshCwIcon size={14} className={loadingList ? 'spin' : ''} />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              className="stock-transfer-btn-create"
              onClick={handleStartCreateTransfer}
            >
              <span>+</span> Create New Transfer
            </button>
          </div>

          <div
            className="card stock-transfer-list-card"
            style={{
              background: '#ffffff',
              borderRadius: '16px',
              border: '1px solid #e2e8f0',
              boxShadow: '0 4px 20px rgba(15, 23, 42, 0.05)',
              padding: '24px',
            }}
          >

            {/* Incoming Transfers Alert Banner - Dispatched / In Transit Only */}
            {(() => {
              const incomingPending = transfers.filter(
                (t) =>
                  checkIsDestinationBranch(t) &&
                  (t.status === 'in_transit' || t.status === 'partially_received')
              );

              if (incomingPending.length === 0) return null;

              return (
                <div
                  style={{
                    background: 'linear-gradient(135deg, #ecfdf5 0%, #d1fae5 100%)',
                    border: '1px solid #a7f3d0',
                    borderRadius: '12px',
                    padding: '0.9rem 1.25rem',
                    marginBottom: '1.25rem',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '1rem',
                    flexWrap: 'wrap',
                    boxShadow: '0 2px 8px rgba(16, 185, 129, 0.1)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                    <div
                      style={{
                        width: '38px',
                        height: '38px',
                        borderRadius: '10px',
                        background: '#16a34a',
                        color: '#ffffff',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                        boxShadow: '0 2px 6px rgba(22, 163, 74, 0.3)',
                      }}
                    >
                      <TruckIcon size={20} />
                    </div>
                    <div>
                      <div style={{ fontWeight: 800, color: '#065f46', fontSize: '0.92rem' }}>
                        {incomingPending.length} Incoming Stock Transfer{incomingPending.length > 1 ? 's' : ''} In Transit
                      </div>
                      <div style={{ fontSize: '0.8rem', color: '#047857', marginTop: '2px' }}>
                        Transfers dispatched to {currentBranchObj?.name || 'your branch'}. Click <strong>Receive Stock</strong> in the table below to credit stock into your live inventory.
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* Filters Toolbar - Date Filter Only */}
            <div
              className="stock-transfer-filters-toolbar"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                background: '#f8fafc',
                padding: '0.75rem 1rem',
                borderRadius: '12px',
                border: '1px solid #e2e8f0',
                marginBottom: '1.25rem',
                flexWrap: 'wrap',
                gap: '0.75rem',
              }}
            >
              <div className="stock-transfer-filters-left" style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                <span
                  style={{
                    fontSize: '0.85rem',
                    fontWeight: 600,
                    color: '#475569',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <FilterIcon size={14} /> Date Range:
                </span>

                {/* Date Range Filter Capsule */}
                <div
                  className="stock-transfer-date-capsule"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.4rem',
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    borderRadius: '8px',
                    padding: '0 0.6rem',
                    height: '38px',
                    boxSizing: 'border-box',
                    flex: '1 1 auto',
                    maxWidth: '100%',
                  }}
                >
                  <CalendarIcon size={14} style={{ color: '#94a3b8', flexShrink: 0 }} />
                  <input
                    type="date"
                    value={filterFromDate}
                    onChange={(e) => {
                      setFilterFromDate(e.target.value);
                      setCurrentPage(1);
                    }}
                    title="From Date"
                    style={{
                      border: 'none',
                      outline: 'none',
                      fontSize: '0.82rem',
                      color: filterFromDate ? '#1e293b' : '#64748b',
                      background: 'transparent',
                      padding: '0',
                      width: '110px',
                      minWidth: 0,
                      flex: '1 1 auto',
                      cursor: 'pointer',
                    }}
                  />
                  <span style={{ color: '#94a3b8', fontSize: '0.8rem', padding: '0 2px' }}>–</span>
                  <input
                    type="date"
                    value={filterToDate}
                    onChange={(e) => {
                      setFilterToDate(e.target.value);
                      setCurrentPage(1);
                    }}
                    title="To Date"
                    style={{
                      border: 'none',
                      outline: 'none',
                      fontSize: '0.82rem',
                      color: filterToDate ? '#1e293b' : '#64748b',
                      background: 'transparent',
                      padding: '0',
                      width: '110px',
                      minWidth: 0,
                      flex: '1 1 auto',
                      cursor: 'pointer',
                    }}
                  />
                </div>

                {/* Reset Date Filter Button */}
                {(Boolean(filterFromDate) || Boolean(filterToDate)) && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterFromDate('');
                      setFilterToDate('');
                      setCurrentPage(1);
                    }}
                    style={{
                      height: '38px',
                      padding: '0 0.85rem',
                      background: '#f1f5f9',
                      color: '#475569',
                      border: '1px solid #cbd5e1',
                      borderRadius: '8px',
                      fontSize: '0.82rem',
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.35rem',
                      cursor: 'pointer',
                      flexShrink: 0,
                    }}
                  >
                    <XIcon size={13} />
                    <span>Reset Date</span>
                  </button>
                )}
              </div>

              <div className="stock-transfer-meta-bar">
                <div style={{ fontSize: '0.82rem', color: '#64748b' }}>
                  Showing transfers for <strong>{currentBranchObj?.name || 'Current Branch'}</strong>
                </div>

                {/* Mobile View Switcher (Cards / Table) */}
                <div className="stock-transfer-view-toggle">
                  <button
                    type="button"
                    onClick={() => setMobileTableView('cards')}
                    className={`stock-transfer-toggle-btn ${mobileTableView === 'cards' ? 'active' : ''}`}
                    title="Card View (Mobile Optimized)"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="3" width="7" height="7"></rect>
                      <rect x="14" y="3" width="7" height="7"></rect>
                      <rect x="14" y="14" width="7" height="7"></rect>
                      <rect x="3" y="14" width="7" height="7"></rect>
                    </svg>
                    <span>Cards</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setMobileTableView('table')}
                    className={`stock-transfer-toggle-btn ${mobileTableView === 'table' ? 'active' : ''}`}
                    title="Table View (Full Columns)"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 3v18"></path>
                      <rect width="18" height="18" x="3" y="3" rx="2"></rect>
                      <path d="M3 9h18"></path>
                      <path d="M3 15h18"></path>
                    </svg>
                    <span>Table</span>
                  </button>
                </div>
              </div>
            </div>

            {/* 1. Mobile Cards View (Visible on mobile <= 768px when Cards view is selected) */}
            <div className={`stock-transfers-mobile-cards-wrap ${mobileTableView === 'cards' ? 'active' : ''}`}>
              {initialLoading && transfers.length === 0 ? (
                <div className="stock-transfer-mobile-empty" style={{ textAlign: 'center', padding: '2.5rem 1rem', color: '#64748b' }}>
                  <RefreshCwIcon size={24} className="spin" style={{ marginBottom: '8px' }} />
                  <div>Loading stock transfers...</div>
                </div>
              ) : transfers.length === 0 ? (
                <div className="stock-transfer-mobile-empty" style={{ textAlign: 'center', padding: '2.5rem 1rem', color: '#94a3b8' }}>
                  <PackageIcon size={36} style={{ color: '#cbd5e1', marginBottom: '8px' }} />
                  <div style={{ fontWeight: 600, color: '#475569' }}>No stock transfers found</div>
                  <div style={{ fontSize: '0.8rem', marginTop: '4px', color: '#64748b' }}>
                    Click "+ Create New Transfer" above to initiate a branch transfer.
                  </div>
                </div>
              ) : (
                <div className="stock-transfer-cards-list">
                  {transfers.map((trf) => (
                    <div key={trf.id} className="stock-transfer-card-item">
                      <div className="stock-transfer-card-header">
                        <div>
                          <div className="stock-transfer-card-id">{trf.transferNumber}</div>
                          <div className="stock-transfer-card-date">
                            <CalendarIcon size={12} />
                            <span>{trf.transferDate}</span>
                          </div>
                        </div>
                        <div className="stock-transfer-card-status">
                          {renderStatusBadge(trf.status)}
                        </div>
                      </div>

                      <div className="stock-transfer-card-route">
                        <div className="route-node">
                          <span className="route-label">From Branch</span>
                          <span className="route-name" title={trf.fromBranchName || trf.fromBranch}>
                            {trf.fromBranchName || trf.fromBranch}
                          </span>
                        </div>
                        <div className="route-arrow-wrap">
                          <ArrowRightIcon size={15} />
                        </div>
                        <div className="route-node">
                          <span className="route-label">To Branch</span>
                          <span className="route-name" title={trf.toBranchName || trf.toBranch}>
                            {trf.toBranchName || trf.toBranch}
                          </span>
                        </div>
                      </div>

                      <div className="stock-transfer-card-meta">
                        <div className="card-meta-item">
                          <span className="card-meta-label">Items:&nbsp;</span>
                          <span className="card-meta-val">
                            <strong>{trf.itemsCount || 0}</strong> items
                          </span>
                        </div>
                        <div className="card-meta-item">
                          <span className="card-meta-label">Created By:&nbsp;</span>
                          <span className="card-meta-val" title={trf.requestedByName || 'Staff'}>
                            {trf.requestedByName || 'Staff'}
                          </span>
                        </div>
                      </div>

                      <div className="stock-transfer-card-footer">
                        {renderActionButtons(trf, true)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 2. Desktop & Responsive Mobile Table Container */}
            <div className={`stock-transfer-table-wrapper ${mobileTableView === 'cards' ? 'mobile-hidden' : 'mobile-active'}`}>
              <div className="stock-transfer-scroll-hint">
                <span>↔ Swipe horizontally to view full transfer columns</span>
              </div>
              <table
                className="table stock-transfer-table"
                style={{
                  borderCollapse: 'separate',
                  borderSpacing: '0',
                }}
              >
                <thead>
                  <tr style={{ background: '#f8fafc', color: '#475569', textAlign: 'left' }}>
                    <th className="sticky-col-left" style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      Transfer No.
                    </th>
                    <th style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      From Branch
                    </th>
                    <th style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      To Branch
                    </th>
                    <th style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      Date
                    </th>
                    <th style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      Status
                    </th>
                    <th style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      Items
                    </th>
                    <th style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      Created By
                    </th>
                    <th
                      style={{
                        padding: '0.85rem 1rem',
                        borderBottom: '1px solid #e2e8f0',
                        fontWeight: 700,
                        textAlign: 'right',
                      }}
                    >
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody style={{ opacity: loadingList && !initialLoading ? 0.65 : 1, transition: 'opacity 0.2s ease' }}>
                  {initialLoading && transfers.length === 0 ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', padding: '3rem', color: '#64748b' }}>
                        <RefreshCwIcon size={24} className="spin" style={{ marginBottom: '8px' }} />
                        <div>Loading stock transfers...</div>
                      </td>
                    </tr>
                  ) : transfers.length === 0 ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', padding: '3rem', color: '#94a3b8' }}>
                        <PackageIcon size={36} style={{ color: '#cbd5e1', marginBottom: '8px' }} />
                        <div style={{ fontWeight: 600, color: '#475569' }}>No stock transfers found</div>
                        <div style={{ fontSize: '0.8rem', marginTop: '4px' }}>
                          Click "+ Create New Transfer" above to initiate a branch transfer.
                        </div>
                      </td>
                    </tr>
                  ) : (
                    transfers.map((trf) => (
                      <tr
                        key={trf.id}
                        style={{
                          borderBottom: '1px solid #f1f5f9',
                          transition: 'background 0.15s ease',
                        }}
                        onMouseEnter={(e) => (e.currentTarget.style.background = '#f8fafc')}
                        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      >
                        <td className="sticky-col-left" style={{ padding: '0.9rem 1rem', fontWeight: 700, color: '#1e293b' }}>
                          <span style={{ display: 'block' }}>{trf.transferNumber}</span>
                          <span className="trf-mobile-subdate" style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 500, marginTop: '2px' }}>
                            {trf.transferDate}
                          </span>
                        </td>
                        <td style={{ padding: '0.9rem 1rem', color: '#334155' }}>
                          {trf.fromBranchName || trf.fromBranch}
                        </td>
                        <td style={{ padding: '0.9rem 1rem', color: '#334155' }}>
                          {trf.toBranchName || trf.toBranch}
                        </td>
                        <td style={{ padding: '0.9rem 1rem', color: '#64748b', fontSize: '0.82rem' }}>
                          {trf.transferDate}
                        </td>
                        <td style={{ padding: '0.9rem 1rem' }}>{renderStatusBadge(trf.status)}</td>
                        <td style={{ padding: '0.9rem 1rem', fontWeight: 600, color: '#0f172a' }}>
                          {trf.itemsCount || 0}
                        </td>
                        <td style={{ padding: '0.9rem 1rem', color: '#475569' }}>
                          {trf.requestedByName || 'Staff'}
                        </td>
                        <td style={{ padding: '0.9rem 1rem', textAlign: 'right' }}>
                          {renderActionButtons(trf, false)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginTop: '1.25rem',
                paddingTop: '1rem',
                borderTop: '1px solid #f1f5f9',
                fontSize: '0.82rem',
                color: '#64748b',
                flexWrap: 'wrap',
                gap: '0.75rem',
              }}
            >
              <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                <button
                  type="button"
                  disabled={currentPage <= 1}
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  style={{
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    borderRadius: '6px',
                    padding: '0.3rem 0.6rem',
                    cursor: currentPage <= 1 ? 'not-allowed' : 'pointer',
                    opacity: currentPage <= 1 ? 0.5 : 1,
                  }}
                >
                  &lt;
                </button>
                {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                  const pageNum = i + 1;
                  const isActive = pageNum === currentPage;
                  return (
                    <button
                      key={pageNum}
                      type="button"
                      onClick={() => setCurrentPage(pageNum)}
                      style={{
                        background: isActive
                          ? isStoreManager
                            ? '#653B4B'
                            : isSuperAdmin
                            ? '#49364A'
                            : '#6366f1'
                          : '#ffffff',
                        color: isActive ? '#ffffff' : '#334155',
                        border: isActive
                          ? isStoreManager
                            ? '1px solid #653B4B'
                            : isSuperAdmin
                            ? '1px solid #49364A'
                            : '1px solid #6366f1'
                          : '1px solid #cbd5e1',
                        borderRadius: '6px',
                        padding: '0.3rem 0.65rem',
                        fontWeight: isActive ? 700 : 500,
                        cursor: 'pointer',
                      }}
                    >
                      {pageNum}
                    </button>
                  );
                })}
                <button
                  type="button"
                  disabled={currentPage >= totalPages}
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  style={{
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    borderRadius: '6px',
                    padding: '0.3rem 0.6rem',
                    cursor: currentPage >= totalPages ? 'not-allowed' : 'pointer',
                    opacity: currentPage >= totalPages ? 0.5 : 1,
                  }}
                >
                  &gt;
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          SCREEN 2: CREATE STOCK TRANSFER – BASIC DETAILS (WIZARD STEP 1)
          ========================================================================= */}
      {activeView === 'create_step1' && (
        <div
          className="card create-transfer-card"
          style={{
            background: '#ffffff',
            borderRadius: '16px',
            border: '1px solid #e2e8f0',
            boxShadow: '0 4px 20px rgba(15, 23, 42, 0.05)',
            padding: '2rem',
            maxWidth: '850px',
            margin: '0 auto',
            width: '100%',
          }}
        >
          {/* Header Row */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.25rem' }}>
            <button
              type="button"
              onClick={() => setActiveView('list')}
              style={{
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '8px',
                padding: '0.45rem 0.8rem',
                fontSize: '0.82rem',
                fontWeight: 600,
                color: '#475569',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                cursor: 'pointer',
              }}
            >
              ← Back to List
            </button>
            <h3 style={{ fontSize: '1.25rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>
              Create New Stock Transfer
            </h3>
          </div>

          {/* Stepper Progress */}
          {renderCreateStepper(1)}

          {/* Form Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1.25rem' }}>
            {/* Transfer Number */}
            <div>
              <label className="form-label" style={{ fontWeight: 600, fontSize: '0.85rem', color: '#334155' }}>
                Transfer Number
              </label>
              <input
                type="text"
                className="form-input"
                value={nextTransferNumber}
                disabled
                style={{
                  background: '#f1f5f9',
                  color: '#64748b',
                  fontWeight: 700,
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  padding: '0.65rem 0.85rem',
                }}
              />
              <span style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '3px', display: 'block' }}>
                Auto generated
              </span>
            </div>

            {/* From Branch (Source - Read Only) */}
            <div>
              <label className="form-label" style={{ fontWeight: 600, fontSize: '0.85rem', color: '#334155' }}>
                From Branch <span style={{ fontSize: '0.75rem', color: '#64748b', fontWeight: 500, marginLeft: '4px' }}>(Current Branch - Read Only)</span>
              </label>
              <input
                type="text"
                className="form-input"
                value={`${currentBranchObj?.name || wizardFromBranch} (${currentBranchObj?.code || wizardFromBranch})`}
                disabled
                readOnly
                style={{
                  background: '#f8fafc',
                  color: '#1e293b',
                  fontWeight: 600,
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  padding: '0.65rem 0.85rem',
                  cursor: 'not-allowed',
                }}
              />
            </div>

            {/* To Branch */}
            <div>
              <label className="form-label" style={{ fontWeight: 600, fontSize: '0.85rem', color: '#334155' }}>
                To Branch *
              </label>
              <select
                className="form-input"
                value={wizardToBranch}
                onChange={(e) => setWizardToBranch(e.target.value)}
                style={{
                  borderRadius: '8px',
                  borderColor: '#cbd5e1',
                  padding: '0.65rem 0.85rem',
                }}
              >
                <option value="">-- Select Destination Branch --</option>
                {branches
                  .filter((b) => b.code !== currentBranchObj?.code && b.id !== currentBranchObj?.id)
                  .map((b) => (
                    <option key={b.id} value={b.code}>
                      {b.name} ({b.code})
                    </option>
                  ))}
              </select>
            </div>

            {/* Transfer Date */}
            <div>
              <label className="form-label" style={{ fontWeight: 600, fontSize: '0.85rem', color: '#334155' }}>
                Transfer Date *
              </label>
              <input
                type="date"
                className="form-input"
                value={wizardTransferDate}
                onChange={(e) => setWizardTransferDate(e.target.value)}
                style={{
                  borderRadius: '8px',
                  borderColor: '#cbd5e1',
                  padding: '0.65rem 0.85rem',
                }}
              />
            </div>

            {/* Requested By */}
            <div>
              <label className="form-label" style={{ fontWeight: 600, fontSize: '0.85rem', color: '#334155' }}>
                Requested By *
              </label>
              <input
                type="text"
                className="form-input"
                value={user.name}
                disabled
                style={{
                  background: '#f8fafc',
                  color: '#334155',
                  fontWeight: 600,
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  padding: '0.65rem 0.85rem',
                }}
              />
            </div>
          </div>

          {/* Notes */}
          <div style={{ marginTop: '1.25rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
              <label className="form-label" style={{ fontWeight: 600, fontSize: '0.85rem', color: '#334155', margin: 0 }}>
                Notes (Optional)
              </label>
              <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                {wizardNotes.length}/500
              </span>
            </div>
            <textarea
              className="form-input"
              rows={3}
              maxLength={500}
              placeholder="Urgent stock requirement for destination branch..."
              value={wizardNotes}
              onChange={(e) => setWizardNotes(e.target.value)}
              style={{
                borderRadius: '8px',
                borderColor: '#cbd5e1',
                padding: '0.75rem',
                width: '100%',
                resize: 'vertical',
              }}
            />
          </div>

          {/* Footer Action */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '2rem' }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleStep1Next}
              style={{
                background: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#6366f1',
                color: '#ffffff',
                border: 'none',
                padding: '0.7rem 1.75rem',
                borderRadius: '10px',
                fontWeight: 700,
                fontSize: '0.92rem',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.5rem',
                cursor: 'pointer',
                boxShadow: isStoreManager
                  ? '0 4px 12px rgba(101, 59, 75, 0.25)'
                  : isSuperAdmin
                  ? '0 4px 12px rgba(73, 54, 74, 0.25)'
                  : '0 4px 12px rgba(99, 102, 241, 0.25)',
              }}
            >
              Next: Add Products →
            </button>
          </div>
        </div>
      )}

      {/* =========================================================================
          SCREEN 3: ADD PRODUCTS – TRANSFER ITEMS (WIZARD STEP 2)
          ========================================================================= */}
      {activeView === 'create_step2' && (
        <div
          className="card add-products-card"
          style={{
            background: '#ffffff',
            borderRadius: '16px',
            border: '1px solid #e2e8f0',
            boxShadow: '0 4px 20px rgba(15, 23, 42, 0.05)',
            padding: '2rem',
          }}
        >
          {/* Header */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <button
                type="button"
                onClick={() => setActiveView('create_step1')}
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '8px',
                  padding: '0.45rem 0.8rem',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  color: '#475569',
                  cursor: 'pointer',
                }}
              >
                ← Back
              </button>
              <h3 style={{ fontSize: '1.25rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>
                Add Products – Transfer Items
              </h3>
            </div>

            <div
              style={{
                fontSize: '0.85rem',
                background: isStoreManager ? '#F5EBEF' : isSuperAdmin ? '#F3EDF3' : '#ede9fe',
                color: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#5b21b6',
                border: isStoreManager ? '1px solid #E4D5DC' : isSuperAdmin ? '1px solid #D8CBD8' : 'none',
                padding: '0.4rem 0.85rem',
                borderRadius: '8px',
                fontWeight: 600,
              }}
            >
              Source Branch: <strong>{wizardFromBranch}</strong> → Target: <strong>{wizardToBranch}</strong>
            </div>
          </div>

          {/* Stepper Progress */}
          {renderCreateStepper(2)}

          {/* Product Search Input with Barcode Icon & Category Filter */}
          <div style={{ position: 'relative', marginBottom: '1.5rem' }}>
            <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
              <div style={{ position: 'relative', flex: 1 }}>
                <input
                  type="text"
                  className="form-input"
                  placeholder="Search products by name, SKU or barcode..."
                  value={productSearchQuery}
                  onFocus={() => setShowProductDropdown(true)}
                  onChange={(e) => {
                    setProductSearchQuery(e.target.value);
                    setShowProductDropdown(true);
                  }}
                  style={{
                    borderRadius: '10px',
                    borderColor: '#cbd5e1',
                    padding: '0.75rem 3rem 0.75rem 2.5rem',
                    fontSize: '0.92rem',
                    width: '100%',
                  }}
                />
                <span
                  style={{
                    position: 'absolute',
                    left: '12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: '#94a3b8',
                  }}
                >
                  <SearchIcon size={18} />
                </span>
                <button
                  type="button"
                  title="Barcode scanner"
                  onClick={() => {
                    showToast('Barcode scanner ready. Focus search bar to scan item.', 'info');
                  }}
                  style={{
                    position: 'absolute',
                    right: '10px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: '#f1f5f9',
                    border: '1px solid #cbd5e1',
                    borderRadius: '6px',
                    padding: '0.3rem 0.5rem',
                    fontSize: '0.75rem',
                    color: '#475569',
                    cursor: 'pointer',
                  }}
                >
                  |||| Barcode
                </button>
              </div>

              {wizardCategories.length > 0 && (
                <select
                  className="form-input"
                  value={wizardCategoryFilter}
                  onChange={(e) => {
                    setWizardCategoryFilter(e.target.value);
                    setShowProductDropdown(true);
                  }}
                  style={{
                    width: '180px',
                    borderRadius: '10px',
                    borderColor: '#cbd5e1',
                    padding: '0.75rem 0.85rem',
                    fontSize: '0.88rem',
                    background: '#ffffff',
                    color: '#334155',
                    cursor: 'pointer',
                  }}
                >
                  <option value="ALL">All Categories</option>
                  {wizardCategories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {/* Dropdown Results */}
            {showProductDropdown && (
              <div
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  right: 0,
                  background: '#ffffff',
                  border: '1px solid #cbd5e1',
                  borderRadius: '10px',
                  boxShadow: '0 10px 25px rgba(15, 23, 42, 0.15)',
                  maxHeight: '280px',
                  overflowY: 'auto',
                  zIndex: 50,
                  marginTop: '4px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    padding: '0.5rem 0.85rem',
                    background: '#f8fafc',
                    borderBottom: '1px solid #f1f5f9',
                    fontSize: '0.78rem',
                    color: '#64748b',
                  }}
                >
                  <span>Select Product to Add</span>
                  <span
                    onClick={() => setShowProductDropdown(false)}
                    style={{ cursor: 'pointer', fontWeight: 600, color: '#ef4444' }}
                  >
                    Close ✕
                  </span>
                </div>
                {loadingProducts ? (
                  <div style={{ padding: '1rem', textAlign: 'center', color: '#64748b', fontSize: '0.85rem' }}>
                    Loading products...
                  </div>
                ) : branchProducts.length === 0 ? (
                  <div style={{ padding: '1rem', textAlign: 'center', color: '#94a3b8', fontSize: '0.85rem' }}>
                    No products found matching "{productSearchQuery}"
                  </div>
                ) : (
                  branchProducts.map((p) => {
                    const isAlreadyAdded = wizardLines.some((l) => l.lineKey === (p.variantId || p.id));
                    const stock = p.availableStockUnits;
                    const isOutOfStock = stock <= 0;
                    return (
                      <div
                        key={p.variantId || p.id}
                        onClick={() => {
                          if (isAlreadyAdded) return;
                          if (isOutOfStock) {
                            showToast(`"${p.name}" has 0 stock at ${wizardFromBranch}. Cannot transfer out of stock items.`, 'error');
                            return;
                          }
                          handleAddProductToTransfer(p);
                        }}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '0.65rem 0.85rem',
                          borderBottom: '1px solid #f8fafc',
                          cursor: isAlreadyAdded || isOutOfStock ? 'not-allowed' : 'pointer',
                          background: isAlreadyAdded ? '#f8fafc' : isOutOfStock ? '#fef2f2' : '#ffffff',
                          opacity: isAlreadyAdded ? 0.6 : isOutOfStock ? 0.8 : 1,
                        }}
                        onMouseEnter={(e) => {
                          if (!isAlreadyAdded && !isOutOfStock) e.currentTarget.style.background = '#f1f5f9';
                        }}
                        onMouseLeave={(e) => {
                          if (!isAlreadyAdded && !isOutOfStock) e.currentTarget.style.background = isOutOfStock ? '#fef2f2' : '#ffffff';
                        }}
                      >
                        <div>
                          <div style={{ fontWeight: 600, color: '#1e293b', fontSize: '0.88rem' }}>
                            {p.name}
                          </div>
                          <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
                            SKU: {p.sku || 'N/A'} {p.barcode ? `• Barcode: ${p.barcode}` : ''}
                          </div>
                        </div>
                        <div style={{ textAlign: 'right' }}>
                          <span
                            style={{
                              fontSize: '0.8rem',
                              fontWeight: 700,
                              color: stock > 0 ? '#15803d' : '#b91c1c',
                              background: stock > 0 ? '#dcfce7' : '#fee2e2',
                              padding: '0.2rem 0.5rem',
                              borderRadius: '6px',
                            }}
                          >
                            Stock: {stock} {p.unit}
                          </span>
                          {isAlreadyAdded && (
                            <div
                              style={{
                                fontSize: '0.72rem',
                                color: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#6366f1',
                                marginTop: '2px',
                                fontWeight: 600,
                              }}
                            >
                              ✓ Added
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>

          {/* Table of Added Items Matching Screen 3 */}
          <div style={{ overflowX: 'auto', marginBottom: '1.5rem' }}>
            <table
              className="table"
              style={{
                width: '100%',
                borderCollapse: 'separate',
                borderSpacing: '0',
                fontSize: '0.88rem',
              }}
            >
              <thead>
                <tr style={{ background: '#f8fafc', color: '#475569', textAlign: 'left' }}>
                  <th style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                    Product
                  </th>
                  <th
                    style={{
                      padding: '0.85rem 1rem',
                      borderBottom: '1px solid #e2e8f0',
                      fontWeight: 700,
                      textAlign: 'center',
                    }}
                  >
                    Available Stock ({wizardFromBranch})
                  </th>
                  <th
                    style={{
                      padding: '0.85rem 1rem',
                      borderBottom: '1px solid #e2e8f0',
                      fontWeight: 700,
                      textAlign: 'center',
                      width: '160px',
                    }}
                  >
                    Transfer Qty *
                  </th>
                  <th style={{ padding: '0.85rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                    Unit
                  </th>
                  <th
                    style={{
                      padding: '0.85rem 1rem',
                      borderBottom: '1px solid #e2e8f0',
                      fontWeight: 700,
                      textAlign: 'center',
                      width: '80px',
                    }}
                  >
                    Action
                  </th>
                </tr>
              </thead>
              <tbody>
                {wizardLines.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: '3rem', color: '#94a3b8' }}>
                      <PackageIcon size={32} style={{ color: '#cbd5e1', marginBottom: '6px' }} />
                      <div>No products added yet.</div>
                      <div style={{ fontSize: '0.8rem', marginTop: '4px' }}>
                        Type a product name, SKU or barcode in the search bar above to add.
                      </div>
                    </td>
                  </tr>
                ) : (
                  wizardLines.map((line) => {
                    const maxStock = line.availableStockMilli / 1000;
                    const hasError = line.transferQty <= 0 || line.transferQty > maxStock;
                    return (
                      <tr key={line.lineKey} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '0.85rem 1rem' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                            <div
                              style={{
                                width: '36px',
                                height: '36px',
                                borderRadius: '8px',
                                background: isStoreManager ? '#F5EBEF' : isSuperAdmin ? '#F3EDF3' : '#f1f5f9',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#6366f1',
                              }}
                            >
                              <PackageIcon size={18} />
                            </div>
                            <div>
                              <div style={{ fontWeight: 700, color: '#1e293b' }}>{line.name}</div>
                              <div style={{ fontSize: '0.78rem', color: '#64748b' }}>
                                SKU: {line.sku} {line.barcode ? `• ${line.barcode}` : ''}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td style={{ padding: '0.85rem 1rem', textAlign: 'center', fontWeight: 600, color: '#334155' }}>
                          {maxStock}
                        </td>
                        <td style={{ padding: '0.85rem 1rem', textAlign: 'center' }}>
                          <input
                            type="number"
                            min="0.001"
                            max={maxStock}
                            step="any"
                            className="form-input"
                            value={line.transferQty === 0 ? '' : line.transferQty}
                            onChange={(e) => handleUpdateLineQty(line.lineKey, parseFloat(e.target.value))}
                            style={{
                              width: '100%',
                              textAlign: 'center',
                              borderRadius: '8px',
                              fontWeight: 700,
                              borderColor: hasError ? '#ef4444' : '#cbd5e1',
                              background: hasError ? '#fef2f2' : '#ffffff',
                              color: hasError ? '#b91c1c' : '#0f172a',
                            }}
                          />
                          {line.transferQty > maxStock && (
                            <div style={{ fontSize: '0.72rem', color: '#dc2626', marginTop: '2px' }}>
                              Exceeds stock ({maxStock})
                            </div>
                          )}
                        </td>
                        <td style={{ padding: '0.85rem 1rem', color: '#475569', fontWeight: 500 }}>
                          {line.unit}
                        </td>
                        <td style={{ padding: '0.85rem 1rem', textAlign: 'center' }}>
                          <button
                            type="button"
                            onClick={() => handleRemoveLine(line.lineKey)}
                            title="Remove product"
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: '#94a3b8',
                              cursor: 'pointer',
                              padding: '0.35rem',
                              borderRadius: '6px',
                            }}
                            onMouseEnter={(e) => (e.currentTarget.style.color = '#ef4444')}
                            onMouseLeave={(e) => (e.currentTarget.style.color = '#94a3b8')}
                          >
                            <Trash2Icon size={16} />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Footer Bar */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              paddingTop: '1rem',
              borderTop: '1px solid #f1f5f9',
            }}
          >
            <div style={{ fontWeight: 700, color: '#334155', fontSize: '0.92rem' }}>
              Total Items: <span style={{ color: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#6366f1' }}>{wizardLines.length}</span>
            </div>

            <div style={{ display: 'flex', gap: '0.75rem' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setActiveView('create_step1')}
                style={{
                  background: '#f8fafc',
                  border: '1px solid #cbd5e1',
                  borderRadius: '10px',
                  padding: '0.65rem 1.25rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={wizardLines.length === 0}
                onClick={handleStep2Next}
                style={{
                  background: wizardLines.length === 0
                    ? '#94a3b8'
                    : isStoreManager
                    ? '#653B4B'
                    : isSuperAdmin
                    ? '#49364A'
                    : '#6366f1',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '10px',
                  padding: '0.65rem 1.5rem',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  cursor: wizardLines.length === 0 ? 'not-allowed' : 'pointer',
                  boxShadow: wizardLines.length === 0
                    ? 'none'
                    : isStoreManager
                    ? '0 4px 12px rgba(101, 59, 75, 0.25)'
                    : isSuperAdmin
                    ? '0 4px 12px rgba(73, 54, 74, 0.25)'
                    : '0 4px 12px rgba(99, 102, 241, 0.25)',
                }}
              >
                Next: Review →
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          SCREEN 4: REVIEW & CONFIRM (WIZARD STEP 3)
          ========================================================================= */}
      {activeView === 'create_step3' && (
        <div
          className="card review-transfer-card"
          style={{
            background: '#ffffff',
            borderRadius: '16px',
            border: '1px solid #e2e8f0',
            boxShadow: '0 4px 20px rgba(15, 23, 42, 0.05)',
            padding: '2rem',
            maxWidth: '900px',
            margin: '0 auto',
            width: '100%',
          }}
        >
          {/* Header */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.25rem' }}>
            <button
              type="button"
              onClick={() => setActiveView('create_step2')}
              style={{
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '8px',
                padding: '0.45rem 0.8rem',
                fontSize: '0.82rem',
                fontWeight: 600,
                color: '#475569',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                cursor: 'pointer',
              }}
            >
              ← Back
            </button>
            <h3 style={{ fontSize: '1.25rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>
              Review &amp; Confirm Transfer
            </h3>
          </div>

          {/* Stepper Progress */}
          {renderCreateStepper(3)}

          {/* Transfer Summary Box */}
          <div
            style={{
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              borderRadius: '12px',
              padding: '1.25rem',
              marginBottom: '1.75rem',
            }}
          >
            <h4 style={{ margin: '0 0 1rem 0', fontSize: '0.95rem', fontWeight: 700, color: '#334155' }}>
              Transfer Summary
            </h4>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: '1rem',
                fontSize: '0.86rem',
              }}
            >
              <div>
                <span style={{ color: '#64748b' }}>Transfer Number</span>
                <div style={{ fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                  {nextTransferNumber}
                </div>
              </div>
              <div>
                <span style={{ color: '#64748b' }}>From Branch</span>
                <div style={{ fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                  {branches.find((b) => b.code === wizardFromBranch)?.name || wizardFromBranch}
                </div>
              </div>
              <div>
                <span style={{ color: '#64748b' }}>To Branch</span>
                <div style={{ fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                  {branches.find((b) => b.code === wizardToBranch)?.name || wizardToBranch}
                </div>
              </div>
              <div>
                <span style={{ color: '#64748b' }}>Transfer Date</span>
                <div style={{ fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                  {wizardTransferDate}
                </div>
              </div>
              <div>
                <span style={{ color: '#64748b' }}>Requested By</span>
                <div style={{ fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                  {user.name}
                </div>
              </div>
              <div>
                <span style={{ color: '#64748b' }}>Notes</span>
                <div style={{ fontWeight: 500, color: '#334155', marginTop: '2px' }}>
                  {wizardNotes || 'None'}
                </div>
              </div>
            </div>
          </div>

          {/* Items Table */}
          <div style={{ marginBottom: '1.75rem' }}>
            <h4 style={{ margin: '0 0 0.85rem 0', fontSize: '0.95rem', fontWeight: 700, color: '#334155' }}>
              Items ({wizardLines.length})
            </h4>
            <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: '10px' }}>
              <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', color: '#475569', textAlign: 'left' }}>
                    <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      Product
                    </th>
                    <th
                      style={{
                        padding: '0.75rem 1rem',
                        borderBottom: '1px solid #e2e8f0',
                        fontWeight: 700,
                        textAlign: 'center',
                      }}
                    >
                      Qty
                    </th>
                    <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>
                      Unit
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {wizardLines.map((l) => (
                    <tr key={l.lineKey} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.75rem 1rem', fontWeight: 600, color: '#1e293b' }}>
                        {l.name}
                      </td>
                      <td style={{ padding: '0.75rem 1rem', textAlign: 'center', fontWeight: 700, color: '#0f172a' }}>
                        {l.transferQty}
                      </td>
                      <td style={{ padding: '0.75rem 1rem', color: '#64748b' }}>{l.unit}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Buttons: Cancel, Previous, Confirm Transfer */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '0.75rem',
              paddingTop: '1.25rem',
              borderTop: '1px solid #f1f5f9',
            }}
          >
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setActiveView('list')}
              style={{
                background: '#ffffff',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                padding: '0.65rem 1.25rem',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setActiveView('create_step2')}
              style={{
                background: '#f8fafc',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                padding: '0.65rem 1.25rem',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Previous
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={submittingCreate}
              onClick={handleConfirmTransfer}
              style={{
                background: submittingCreate
                  ? '#94a3b8'
                  : isStoreManager
                  ? '#653B4B'
                  : isSuperAdmin
                  ? '#49364A'
                  : '#6366f1',
                color: '#ffffff',
                border: 'none',
                borderRadius: '8px',
                padding: '0.65rem 1.75rem',
                fontWeight: 700,
                cursor: submittingCreate ? 'not-allowed' : 'pointer',
                boxShadow: submittingCreate
                  ? 'none'
                  : isStoreManager
                  ? '0 4px 12px rgba(101, 59, 75, 0.25)'
                  : isSuperAdmin
                  ? '0 4px 12px rgba(73, 54, 74, 0.25)'
                  : '0 4px 12px rgba(99, 102, 241, 0.25)',
              }}
            >
              {submittingCreate ? 'Saving Transfer...' : 'Confirm Transfer'}
            </button>
          </div>
        </div>
      )}

      {/* =========================================================================
          SCREEN 5 & SCREEN 6: TRANSFER DETAILS, STATUS TRACKING & STOCK MOVEMENTS
          ========================================================================= */}
      {activeView === 'details' && detailedTransfer && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
          {/* SCREEN 5 CARD: Transfer Details & Status Tracking */}
          <div
            className="card transfer-details-card"
            style={{
              background: '#ffffff',
              borderRadius: '16px',
              border: '1px solid #e2e8f0',
              boxShadow: '0 4px 20px rgba(15, 23, 42, 0.05)',
              padding: '1.75rem',
            }}
          >
            {/* Header row */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '1rem',
                marginBottom: '1.25rem',
                paddingBottom: '1rem',
                borderBottom: '1px solid #f1f5f9',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => setActiveView('list')}
                  style={{
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    borderRadius: '10px',
                    padding: '0.5rem 0.95rem',
                    fontSize: '0.84rem',
                    fontWeight: 600,
                    color: '#334155',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.45rem',
                    cursor: 'pointer',
                    boxShadow: '0 1px 2px rgba(0, 0, 0, 0.05)',
                    transition: 'all 0.15s ease',
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = '#f8fafc')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = '#ffffff')}
                >
                  ← Back to Transfers
                </button>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
                  <div
                    style={{
                      width: '42px',
                      height: '42px',
                      borderRadius: '12px',
                      background: isStoreManager
                        ? 'linear-gradient(135deg, #7A475B 0%, #653B4B 100%)'
                        : isSuperAdmin
                        ? 'linear-gradient(135deg, #604B61 0%, #49364A 100%)'
                        : 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
                      color: '#ffffff',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      boxShadow: isStoreManager
                        ? '0 4px 12px rgba(101, 59, 75, 0.25)'
                        : isSuperAdmin
                        ? '0 4px 12px rgba(73, 54, 74, 0.25)'
                        : '0 4px 12px rgba(99, 102, 241, 0.25)',
                      flexShrink: 0,
                    }}
                  >
                    <FileTextIcon size={20} />
                  </div>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                      <h2
                        style={{
                          fontSize: '1.35rem',
                          fontWeight: 800,
                          color: '#0f172a',
                          margin: 0,
                          letterSpacing: '-0.01em',
                        }}
                      >
                        Transfer Details
                      </h2>
                      <span
                        style={{
                          background: isStoreManager ? '#F5EBEF' : isSuperAdmin ? '#F3EDF3' : '#f1f5f9',
                          color: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#4338ca',
                          fontWeight: 700,
                          fontSize: '0.88rem',
                          padding: '2px 8px',
                          borderRadius: '6px',
                          border: isStoreManager
                            ? '1px solid #E4D5DC'
                            : isSuperAdmin
                            ? '1px solid #D8CBD8'
                            : '1px solid #e0e7ff',
                        }}
                      >
                        {detailedTransfer.transferNumber}
                      </span>
                      {renderStatusBadge(detailedTransfer.status)}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '4px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '0.8rem', color: '#64748b', fontWeight: 600 }}>Route:</span>
                      <span
                        style={{
                          background: '#f8fafc',
                          color: '#334155',
                          padding: '2px 8px',
                          borderRadius: '6px',
                          fontSize: '0.8rem',
                          fontWeight: 600,
                          border: '1px solid #e2e8f0',
                        }}
                      >
                        {detailedTransfer.fromBranchName || detailedTransfer.fromBranch}
                      </span>
                      <span style={{ color: '#94a3b8', fontSize: '0.85rem' }}>➔</span>
                      <span
                        style={{
                          background: '#eff6ff',
                          color: '#1d4ed8',
                          padding: '2px 8px',
                          borderRadius: '6px',
                          fontSize: '0.8rem',
                          fontWeight: 600,
                          border: '1px solid #bfdbfe',
                        }}
                      >
                        {detailedTransfer.toBranchName || detailedTransfer.toBranch}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Action buttons */}
              {(() => {
                const isPending = ['draft', 'requested', 'approved', 'pending'].includes(detailedTransfer.status);
                const isInTransit = detailedTransfer.status === 'in_transit';

                // Strict branch role checks
                const isSendingBranch = 
                  checkIsSourceBranch(detailedTransfer) || 
                  (Boolean(user?.id) && detailedTransfer.requestedBy === user?.id) ||
                  (detailedTransfer.requestedByName != null && user?.name != null && user.name.trim().toLowerCase() === detailedTransfer.requestedByName.trim().toLowerCase()) ||
                  (detailedTransfer.requestedByName != null && user?.username != null && user.username.trim().toLowerCase() === detailedTransfer.requestedByName.trim().toLowerCase());
                const isDestBranch = !isSendingBranch && (checkIsDestinationBranch(detailedTransfer) || isSuperAdmin);

                const canDispatch = isPending && isSendingBranch;
                // STRICTLY REMOVE RECEIVE STOCK FOR SENDING BRANCH
                const canReceive = isInTransit && !isSendingBranch && isDestBranch;
                const canCancel = isPending && (isSendingBranch || isSuperAdmin);

                return (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={handlePrintTransferNote}
                      style={{
                        background: '#ffffff',
                        border: '1px solid #cbd5e1',
                        color: '#334155',
                        padding: '0.6rem 1.1rem',
                        borderRadius: '8px',
                        fontSize: '0.86rem',
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        cursor: 'pointer',
                        boxShadow: '0 1px 2px rgba(0, 0, 0, 0.05)',
                        transition: 'all 0.15s ease',
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = '#f8fafc')}
                      onMouseLeave={(e) => (e.currentTarget.style.background = '#ffffff')}
                    >
                      <PrinterIcon size={16} /> Print Transfer Note
                    </button>

                    {/* 1. Dispatch Transfer Button: Displayed prominently when Pending */}
                    {canDispatch && (
                      <button
                        type="button"
                        className="stock-transfer-btn-details-dispatch"
                        onClick={() => setShowDispatchModal(true)}
                        disabled={submittingDispatch}
                        style={{
                          background: isStoreManager
                            ? 'linear-gradient(135deg, #7A475B 0%, #653B4B 100%)'
                            : isSuperAdmin
                            ? '#49364A'
                            : 'linear-gradient(135deg, #4f46e5 0%, #3730a3 100%)',
                          color: '#ffffff',
                          border: 'none',
                          padding: '0.65rem 1.45rem',
                          borderRadius: '8px',
                          fontSize: '0.88rem',
                          fontWeight: 700,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.55rem',
                          cursor: submittingDispatch ? 'not-allowed' : 'pointer',
                          boxShadow: isStoreManager
                            ? '0 4px 14px rgba(101, 59, 75, 0.45)'
                            : isSuperAdmin
                            ? '0 4px 14px rgba(73, 54, 74, 0.45)'
                            : '0 4px 14px rgba(79, 70, 229, 0.45)',
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <TruckIcon size={18} />
                        <span>{submittingDispatch ? 'Dispatching...' : 'Dispatch Transfer'}</span>
                      </button>
                    )}

                    {/* 2. Receive Stock Button: Destination branch ONLY AFTER dispatch (In Transit) - NEVER for sending branch */}
                    {canReceive && (
                      <button
                        type="button"
                        onClick={() => handleDirectAccept(detailedTransfer.id)}
                        disabled={submittingAcceptId === detailedTransfer.id}
                        style={{
                          background: 'linear-gradient(135deg, #16a34a 0%, #15803d 100%)',
                          color: '#ffffff',
                          border: 'none',
                          padding: '0.65rem 1.45rem',
                          borderRadius: '8px',
                          fontSize: '0.88rem',
                          fontWeight: 700,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.55rem',
                          cursor: submittingAcceptId === detailedTransfer.id ? 'not-allowed' : 'pointer',
                          boxShadow: '0 4px 14px rgba(22, 163, 74, 0.45)',
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <CheckCircleIcon size={18} />
                        <span>{submittingAcceptId === detailedTransfer.id ? 'Receiving...' : 'Receive Stock'}</span>
                      </button>
                    )}

                    {/* 3. Awaiting Dispatch Indicator: Only for receiving branch while transfer is Pending */}
                    {isPending && !isSendingBranch && isDestBranch && (
                      <div
                        style={{
                          padding: '0.55rem 1rem',
                          background: '#fffbeb',
                          border: '1px solid #fde68a',
                          borderRadius: '8px',
                          fontSize: '0.84rem',
                          color: '#92400e',
                          fontWeight: 600,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.45rem',
                        }}
                      >
                        <ClockIcon size={16} /> Awaiting dispatch from {detailedTransfer.fromBranchName || detailedTransfer.fromBranch}
                      </div>
                    )}

                    {/* 4. In Transit Indicator: For sending branch while transfer is In Transit */}
                    {isInTransit && isSendingBranch && (
                      <div
                        style={{
                          padding: '0.55rem 1rem',
                          background: '#eff6ff',
                          border: '1px solid #bfdbfe',
                          borderRadius: '8px',
                          fontSize: '0.84rem',
                          color: '#1e40af',
                          fontWeight: 600,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.45rem',
                        }}
                      >
                        <TruckIcon size={16} /> Dispatched · In transit to {detailedTransfer.toBranchName || detailedTransfer.toBranch}
                      </div>
                    )}

                    {/* Cancel Button: Allowed only when Pending */}
                    {canCancel && (
                      <button
                        type="button"
                        onClick={handleOpenCancelModal}
                        style={{
                          background: '#fee2e2',
                          color: '#b91c1c',
                          border: '1px solid #fecaca',
                          padding: '0.6rem 1rem',
                          borderRadius: '8px',
                          fontSize: '0.86rem',
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        Cancel Transfer
                      </button>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* 4 Modern Stat Cards */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                gap: '1rem',
                marginBottom: '1.5rem',
              }}
            >
              {/* Card 1: Transfer Date */}
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '12px',
                  padding: '1rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.85rem',
                }}
              >
                <div
                  style={{
                    width: '42px',
                    height: '42px',
                    borderRadius: '10px',
                    background: isStoreManager ? '#F5EBEF' : isSuperAdmin ? '#F3EDF3' : '#e0e7ff',
                    color: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#4338ca',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <CalendarIcon size={20} />
                </div>
                <div>
                  <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Transfer Date
                  </div>
                  <div style={{ fontWeight: 800, color: '#0f172a', fontSize: '0.96rem', marginTop: '2px' }}>
                    {detailedTransfer.transferDate}
                  </div>
                </div>
              </div>

              {/* Card 2: Requested By */}
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '12px',
                  padding: '1rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.85rem',
                }}
              >
                <div
                  style={{
                    width: '42px',
                    height: '42px',
                    borderRadius: '10px',
                    background: '#ecfeff',
                    color: '#0891b2',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <UserIcon size={20} />
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Requested By
                  </div>
                  <div
                    style={{
                      fontWeight: 800,
                      color: '#0f172a',
                      fontSize: '0.92rem',
                      marginTop: '2px',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                    title={detailedTransfer.requestedByName}
                  >
                    {detailedTransfer.requestedByName}
                  </div>
                </div>
              </div>

              {/* Card 3: Items Quantity */}
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '12px',
                  padding: '1rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.85rem',
                }}
              >
                <div
                  style={{
                    width: '42px',
                    height: '42px',
                    borderRadius: '10px',
                    background: '#ecfdf5',
                    color: '#059669',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <PackageIcon size={20} />
                </div>
                <div>
                  <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Total Quantity
                  </div>
                  <div style={{ fontWeight: 800, color: '#0f172a', fontSize: '0.96rem', marginTop: '2px' }}>
                    {detailedLines.length} {detailedLines.length === 1 ? 'Product' : 'Products'} (
                    {detailedLines.reduce((acc, l) => acc + (l.qtyMilli / 1000), 0)} units)
                  </div>
                </div>
              </div>

              {/* Card 4: Notes */}
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '12px',
                  padding: '1rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.85rem',
                }}
              >
                <div
                  style={{
                    width: '42px',
                    height: '42px',
                    borderRadius: '10px',
                    background: '#fffbeb',
                    color: '#d97706',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <FileTextIcon size={20} />
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Notes / Remarks
                  </div>
                  <div
                    style={{
                      fontWeight: 600,
                      color: '#334155',
                      fontSize: '0.85rem',
                      marginTop: '2px',
                      wordBreak: 'break-word',
                      overflow: 'hidden',
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                    }}
                    title={detailedTransfer.notes || 'None'}
                  >
                    {detailedTransfer.notes || 'No special remarks recorded.'}
                  </div>
                </div>
              </div>
            </div>

            {/* Split View: Left (Segmented Tabs & Content) & Right (Connected Timeline Tracker) */}
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.45fr) minmax(320px, 1fr)', gap: '1.5rem', alignItems: 'start' }}>
              {/* Left Column */}
              <div>
                {/* Segmented Control Tabs */}
                <div
                  style={{
                    display: 'inline-flex',
                    background: '#f1f5f9',
                    padding: '4px',
                    borderRadius: '10px',
                    gap: '4px',
                    marginBottom: '1rem',
                    border: '1px solid #e2e8f0',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setDetailsTab('items')}
                    style={{
                      background: detailsTab === 'items' ? '#ffffff' : 'transparent',
                      color: detailsTab === 'items' ? '#0f172a' : '#64748b',
                      border: 'none',
                      borderRadius: '8px',
                      padding: '0.45rem 1rem',
                      fontWeight: detailsTab === 'items' ? 700 : 600,
                      fontSize: '0.84rem',
                      cursor: 'pointer',
                      boxShadow: detailsTab === 'items' ? '0 1px 3px rgba(0, 0, 0, 0.08)' : 'none',
                      transition: 'all 0.15s ease',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.4rem',
                    }}
                  >
                    <PackageIcon size={14} />
                    <span>Products ({detailedLines.length})</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setDetailsTab('moves')}
                    style={{
                      background: detailsTab === 'moves' ? '#ffffff' : 'transparent',
                      color: detailsTab === 'moves' ? '#0f172a' : '#64748b',
                      border: 'none',
                      borderRadius: '8px',
                      padding: '0.45rem 1rem',
                      fontWeight: detailsTab === 'moves' ? 700 : 600,
                      fontSize: '0.84rem',
                      cursor: 'pointer',
                      boxShadow: detailsTab === 'moves' ? '0 1px 3px rgba(0, 0, 0, 0.08)' : 'none',
                      transition: 'all 0.15s ease',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.4rem',
                    }}
                  >
                    <TruckIcon size={14} />
                    <span>Stock Moves ({detailedMoves.source.length + detailedMoves.destination.length})</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setDetailsTab('activity')}
                    style={{
                      background: detailsTab === 'activity' ? '#ffffff' : 'transparent',
                      color: detailsTab === 'activity' ? '#0f172a' : '#64748b',
                      border: 'none',
                      borderRadius: '8px',
                      padding: '0.45rem 1rem',
                      fontWeight: detailsTab === 'activity' ? 700 : 600,
                      fontSize: '0.84rem',
                      cursor: 'pointer',
                      boxShadow: detailsTab === 'activity' ? '0 1px 3px rgba(0, 0, 0, 0.08)' : 'none',
                      transition: 'all 0.15s ease',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.4rem',
                    }}
                  >
                    <ClockIcon size={14} />
                    <span>Activity Log ({detailedActivityLog.length})</span>
                  </button>
                </div>

                {/* Tab 1: Products */}
                {detailsTab === 'items' && (
                  <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: '12px', background: '#ffffff' }}>
                    <table
                      className="table"
                      style={{
                        width: '100%',
                        borderCollapse: 'collapse',
                        fontSize: '0.86rem',
                      }}
                    >
                      <thead>
                        <tr style={{ background: '#f8fafc', color: '#475569', textAlign: 'left' }}>
                          <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>Product</th>
                          <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', textAlign: 'center', fontWeight: 700 }}>
                            Dispatched
                          </th>
                          <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', textAlign: 'center', fontWeight: 700 }}>
                            Received
                          </th>
                          <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>Unit</th>
                          <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detailedLines.map((l) => {
                          const isShortage = l.discrepancyMilli > 0;
                          return (
                            <tr key={l.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                              <td style={{ padding: '0.85rem 1rem' }}>
                                <div style={{ fontWeight: 700, color: '#1e293b' }}>{l.itemName}</div>
                                <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '2px' }}>
                                  SKU: {l.itemSku || 'N/A'}
                                </div>
                                {isShortage && (
                                  <div
                                    style={{
                                      fontSize: '0.76rem',
                                      color: '#b45309',
                                      background: '#fef3c7',
                                      border: '1px solid #fde68a',
                                      padding: '2px 8px',
                                      borderRadius: '6px',
                                      marginTop: '5px',
                                      display: 'inline-block',
                                    }}
                                  >
                                    Shortage: {l.discrepancyMilli / 1000} {l.unit} • Reason: {l.discrepancyReason}
                                  </div>
                                )}
                              </td>
                              <td style={{ padding: '0.85rem 1rem', textAlign: 'center', fontWeight: 700, color: '#0f172a' }}>
                                {Boolean(detailedTransfer.dispatchedAt) || ['in_transit', 'completed', 'received', 'partially_received'].includes(detailedTransfer.status) ? (
                                  l.qtyMilli / 1000
                                ) : (
                                  <span style={{ color: '#94a3b8', fontSize: '0.82rem' }}>—</span>
                                )}
                              </td>
                              <td style={{ padding: '0.85rem 1rem', textAlign: 'center' }}>
                                {detailedTransfer.status === 'completed' || detailedTransfer.status === 'partially_received' ? (
                                  <span
                                    style={{
                                      background: isShortage ? '#fef3c7' : '#dcfce7',
                                      color: isShortage ? '#b45309' : '#15803d',
                                      padding: '3px 8px',
                                      borderRadius: '6px',
                                      fontWeight: 700,
                                      fontSize: '0.82rem',
                                    }}
                                  >
                                    {l.receivedQtyMilli / 1000}
                                  </span>
                                ) : (
                                  <span style={{ color: '#94a3b8', fontSize: '0.82rem' }}>—</span>
                                )}
                              </td>
                              <td style={{ padding: '0.85rem 1rem', color: '#64748b' }}>{l.unit}</td>
                              <td style={{ padding: '0.85rem 1rem' }}>
                                {detailedTransfer.status === 'completed' ? (
                                  <span style={{ background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0', padding: '3px 8px', borderRadius: '6px', fontWeight: 700, fontSize: '0.78rem' }}>
                                    ● Received
                                  </span>
                                ) : detailedTransfer.status === 'in_transit' ? (
                                  <span style={{ background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', padding: '3px 8px', borderRadius: '6px', fontWeight: 700, fontSize: '0.78rem' }}>
                                    ● In Transit
                                  </span>
                                ) : (
                                  <span style={{ background: '#fef3c7', color: '#b45309', border: '1px solid #fde68a', padding: '3px 8px', borderRadius: '6px', fontWeight: 700, fontSize: '0.78rem' }}>
                                    ● Pending
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Tab 2: Stock Moves */}
                {detailsTab === 'moves' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                    <div
                      style={{
                        background: '#ffffff',
                        border: '1px solid #e2e8f0',
                        borderRadius: '12px',
                        padding: '1.25rem',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem' }}>
                        <div style={{ fontWeight: 700, color: '#b91c1c', fontSize: '0.9rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{ background: '#fee2e2', color: '#b91c1c', padding: '2px 6px', borderRadius: '4px', fontSize: '0.75rem' }}>OUTFLOW</span>
                          Source Branch – {detailedTransfer.fromBranchName}
                        </div>
                        <span style={{ fontSize: '0.78rem', color: '#64748b' }}>Stock Deducted</span>
                      </div>
                      <table className="table" style={{ width: '100%', fontSize: '0.84rem' }}>
                        <thead>
                          <tr style={{ background: '#fef2f2', color: '#991b1b', textAlign: 'left' }}>
                            <th style={{ padding: '0.5rem 0.75rem' }}>Item</th>
                            <th style={{ padding: '0.5rem 0.75rem', textAlign: 'center' }}>Qty Change</th>
                            <th style={{ padding: '0.5rem 0.75rem' }}>Type</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detailedMoves.source.length === 0 ? (
                            <tr>
                              <td colSpan={3} style={{ textAlign: 'center', padding: '1rem', color: '#94a3b8' }}>
                                No source movements recorded yet.
                              </td>
                            </tr>
                          ) : (
                            detailedMoves.source.map((m) => (
                              <tr key={m.id} style={{ borderBottom: '1px solid #f8fafc' }}>
                                <td style={{ padding: '0.5rem 0.75rem', fontWeight: 600 }}>{m.itemName}</td>
                                <td style={{ padding: '0.5rem 0.75rem', textAlign: 'center', fontWeight: 800, color: '#b91c1c' }}>
                                  -{Math.abs(m.qtyMilli / 1000)}
                                </td>
                                <td style={{ padding: '0.5rem 0.75rem', color: '#64748b' }}>Transfer Out</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>

                    <div
                      style={{
                        background: '#ffffff',
                        border: '1px solid #e2e8f0',
                        borderRadius: '12px',
                        padding: '1.25rem',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem' }}>
                        <div style={{ fontWeight: 700, color: '#15803d', fontSize: '0.9rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{ background: '#dcfce7', color: '#15803d', padding: '2px 6px', borderRadius: '4px', fontSize: '0.75rem' }}>INFLOW</span>
                          Destination Branch – {detailedTransfer.toBranchName}
                        </div>
                        <span style={{ fontSize: '0.78rem', color: '#64748b' }}>Stock Added</span>
                      </div>
                      <table className="table" style={{ width: '100%', fontSize: '0.84rem' }}>
                        <thead>
                          <tr style={{ background: '#f0fdf4', color: '#166534', textAlign: 'left' }}>
                            <th style={{ padding: '0.5rem 0.75rem' }}>Item</th>
                            <th style={{ padding: '0.5rem 0.75rem', textAlign: 'center' }}>Qty Change</th>
                            <th style={{ padding: '0.5rem 0.75rem' }}>Type</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detailedMoves.destination.length === 0 ? (
                            <tr>
                              <td colSpan={3} style={{ textAlign: 'center', padding: '1rem', color: '#94a3b8' }}>
                                {detailedTransfer.status === 'completed'
                                  ? 'No destination movements found.'
                                  : 'Pending receipt confirmation at destination.'}
                              </td>
                            </tr>
                          ) : (
                            detailedMoves.destination.map((m) => (
                              <tr key={m.id} style={{ borderBottom: '1px solid #f8fafc' }}>
                                <td style={{ padding: '0.5rem 0.75rem', fontWeight: 600 }}>{m.itemName}</td>
                                <td style={{ padding: '0.5rem 0.75rem', textAlign: 'center', fontWeight: 800, color: '#15803d' }}>
                                  +{Math.abs(m.qtyMilli / 1000)}
                                </td>
                                <td style={{ padding: '0.5rem 0.75rem', color: '#64748b' }}>Transfer In</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Tab 3: Activity Log */}
                {detailsTab === 'activity' && (
                  <div
                    style={{
                      border: '1px solid #e2e8f0',
                      borderRadius: '12px',
                      padding: '1.25rem',
                      background: '#ffffff',
                    }}
                  >
                    {detailedActivityLog.length === 0 ? (
                      <div style={{ color: '#94a3b8', fontSize: '0.85rem', textAlign: 'center', padding: '1.5rem' }}>
                        No activity records found.
                      </div>
                    ) : (
                      detailedActivityLog.map((log, idx) => (
                        <div
                          key={log.id || idx}
                          style={{
                            display: 'flex',
                            gap: '0.75rem',
                            paddingBottom: '0.85rem',
                            marginBottom: '0.85rem',
                            borderBottom: idx < detailedActivityLog.length - 1 ? '1px solid #f1f5f9' : 'none',
                            fontSize: '0.84rem',
                          }}
                        >
                          <div
                            style={{
                              width: '28px',
                              height: '28px',
                              borderRadius: '50%',
                              background: '#eff6ff',
                              color: '#2563eb',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                            }}
                          >
                            <ClockIcon size={14} />
                          </div>
                          <div>
                            <div style={{ fontWeight: 700, color: '#1e293b' }}>
                              {log.action.replace('stock_transfer.', '').toUpperCase()} by{' '}
                              <span style={{ color: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#6366f1' }}>{log.user_name || 'User'}</span>
                            </div>
                            <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '2px' }}>
                              {new Date(log.created_at).toLocaleString('en-IN')}
                            </div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* Right Column: Connected Timeline Tracker */}
              <div
                style={{
                  background: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: '14px',
                  padding: '1.25rem',
                  boxShadow: '0 2px 8px rgba(15, 23, 42, 0.04)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '1.25rem',
                    paddingBottom: '0.75rem',
                    borderBottom: '1px solid #f1f5f9',
                  }}
                >
                  <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 800, color: '#0f172a' }}>
                    Status Timeline
                  </h4>
                  {renderStatusBadge(detailedTransfer.status)}
                </div>

                {/* Timeline with Connected Vertical Line */}
                <div style={{ position: 'relative', paddingLeft: '0.35rem' }}>
                  {/* Background vertical line */}
                  <div
                    style={{
                      position: 'absolute',
                      left: '14px',
                      top: '12px',
                      bottom: '12px',
                      width: '2px',
                      background: '#e2e8f0',
                      zIndex: 0,
                    }}
                  />

                  {/* Step 1: Transfer Created */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.85rem', position: 'relative', marginBottom: '1.25rem', zIndex: 1 }}>
                    <div
                      style={{
                        width: '24px',
                        height: '24px',
                        borderRadius: '50%',
                        background: '#16a34a',
                        color: '#ffffff',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '0.75rem',
                        fontWeight: 800,
                        flexShrink: 0,
                        boxShadow: '0 2px 4px rgba(22, 163, 74, 0.3)',
                      }}
                    >
                      ✓
                    </div>
                    <div>
                      <div style={{ fontWeight: 700, color: '#1e293b', fontSize: '0.88rem' }}>
                        Transfer Created
                      </div>
                      <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '2px' }}>
                        {new Date(detailedTransfer.createdAt).toLocaleString('en-IN')}
                      </div>
                    </div>
                  </div>

                  {/* Step 2: Dispatched & In Transit */}
                  {(() => {
                    const isCancelled = ['cancelled', 'rejected'].includes(detailedTransfer.status);
                    const isDispatched = Boolean(detailedTransfer.dispatchedAt) || ['in_transit', 'completed', 'received', 'partially_received'].includes(detailedTransfer.status);
                    return (
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.85rem', position: 'relative', marginBottom: '1.25rem', zIndex: 1 }}>
                        <div
                          style={{
                            width: '24px',
                            height: '24px',
                            borderRadius: '50%',
                            background: isDispatched ? '#16a34a' : (isCancelled ? '#ef4444' : '#cbd5e1'),
                            color: '#ffffff',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: '0.75rem',
                            fontWeight: 800,
                            flexShrink: 0,
                            boxShadow: isDispatched ? '0 2px 4px rgba(22, 163, 74, 0.3)' : 'none',
                          }}
                        >
                          {isDispatched ? '✓' : (isCancelled ? '✕' : '○')}
                        </div>
                        <div>
                          <div style={{ fontWeight: 700, color: '#1e293b', fontSize: '0.88rem' }}>
                            Dispatched &amp; In Transit
                          </div>
                          <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '2px' }}>
                            {isCancelled
                              ? 'Transfer cancelled'
                              : detailedTransfer.dispatchedAt
                                ? `Dispatched ${new Date(detailedTransfer.dispatchedAt).toLocaleString('en-IN')}`
                                : (isDispatched ? 'Dispatched' : `Awaiting dispatch from ${detailedTransfer.fromBranchName || 'source branch'}`)}
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {/* Step 3: Received at Destination */}
                  {(() => {
                    const isCancelled = ['cancelled', 'rejected'].includes(detailedTransfer.status);
                    const isDispatched = Boolean(detailedTransfer.dispatchedAt) || ['in_transit', 'completed', 'received', 'partially_received'].includes(detailedTransfer.status);
                    const isReceived = Boolean(detailedTransfer.receivedAt) || ['completed', 'received', 'partially_received'].includes(detailedTransfer.status);
                    return (
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.85rem', position: 'relative', marginBottom: '1.25rem', zIndex: 1 }}>
                        <div
                          style={{
                            width: '24px',
                            height: '24px',
                            borderRadius: '50%',
                            background: isReceived ? '#16a34a' : (isCancelled ? '#ef4444' : '#cbd5e1'),
                            color: '#ffffff',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: '0.75rem',
                            fontWeight: 800,
                            flexShrink: 0,
                            boxShadow: isReceived ? '0 2px 4px rgba(22, 163, 74, 0.3)' : 'none',
                          }}
                        >
                          {isReceived ? '✓' : (isCancelled ? '✕' : '○')}
                        </div>
                        <div>
                          <div style={{ fontWeight: 700, color: '#1e293b', fontSize: '0.88rem' }}>
                            Received at Destination
                          </div>
                          <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '2px' }}>
                            {isCancelled
                              ? 'Transfer cancelled'
                              : detailedTransfer.receivedAt
                                ? `Received ${new Date(detailedTransfer.receivedAt).toLocaleString('en-IN')}`
                                : (isReceived
                                    ? 'Received at branch'
                                    : (isDispatched
                                        ? `In transit to ${detailedTransfer.toBranchName || 'destination'}`
                                        : 'Awaiting dispatch & receipt'))}
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {/* Step 4: Inventory Ledger Synchronized */}
                  {(() => {
                    const isCancelled = ['cancelled', 'rejected'].includes(detailedTransfer.status);
                    const isDispatched = Boolean(detailedTransfer.dispatchedAt) || ['in_transit', 'completed', 'received', 'partially_received'].includes(detailedTransfer.status);
                    const isStockUpdated = Boolean(detailedTransfer.receivedAt) || ['completed', 'received', 'partially_received'].includes(detailedTransfer.status);
                    return (
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.85rem', position: 'relative', marginBottom: '1.25rem', zIndex: 1 }}>
                        <div
                          style={{
                            width: '24px',
                            height: '24px',
                            borderRadius: '50%',
                            background: isStockUpdated ? '#16a34a' : (isCancelled ? '#ef4444' : '#cbd5e1'),
                            color: '#ffffff',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: '0.75rem',
                            fontWeight: 800,
                            flexShrink: 0,
                            boxShadow: isStockUpdated ? '0 2px 4px rgba(22, 163, 74, 0.3)' : 'none',
                          }}
                        >
                          {isStockUpdated ? '✓' : (isCancelled ? '✕' : '○')}
                        </div>
                        <div>
                          <div style={{ fontWeight: 700, color: '#1e293b', fontSize: '0.88rem' }}>
                            Inventory Ledger Synchronized
                          </div>
                          <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '2px' }}>
                            {isCancelled
                              ? 'Transfer cancelled'
                              : isStockUpdated
                                ? `+Stock added at ${detailedTransfer.toBranchName || 'destination'}`
                                : (isDispatched
                                    ? `Source stock deducted; pending destination receipt`
                                    : 'Pending destination receipt confirmation')}
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {/* Step 5: Transfer Completed */}
                  {(() => {
                    const isCancelled = ['cancelled', 'rejected'].includes(detailedTransfer.status);
                    const isCompleted = ['completed', 'received'].includes(detailedTransfer.status);
                    const isPartial = detailedTransfer.status === 'partially_received';
                    return (
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.85rem', position: 'relative', zIndex: 1 }}>
                        <div
                          style={{
                            width: '24px',
                            height: '24px',
                            borderRadius: '50%',
                            background: isCompleted ? '#16a34a' : (isPartial ? '#d97706' : (isCancelled ? '#ef4444' : '#cbd5e1')),
                            color: '#ffffff',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: '0.75rem',
                            fontWeight: 800,
                            flexShrink: 0,
                            boxShadow: isCompleted ? '0 2px 4px rgba(22, 163, 74, 0.3)' : 'none',
                          }}
                        >
                          {isCompleted ? '✓' : (isPartial ? '!' : (isCancelled ? '✕' : '○'))}
                        </div>
                        <div>
                          <div style={{ fontWeight: 700, color: '#1e293b', fontSize: '0.88rem' }}>
                            Transfer Completed
                          </div>
                          <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '2px' }}>
                            {isCancelled
                              ? 'Transfer cancelled'
                              : isCompleted
                                ? 'Transfer cycle finalized successfully'
                                : (isPartial
                                    ? 'Partially received with recorded shortage'
                                    : (detailedTransfer.status === 'in_transit'
                                        ? 'Awaiting destination receipt'
                                        : 'Awaiting dispatch and receipt'))}
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>
            </div>
          </div>

          {/* =========================================================================
              SCREEN 6: AUTOMATIC STOCK MOVEMENT RECORDS (TWO GREEN PANELS)
              ========================================================================= */}
          <div
            className="card stock-movements-card"
            style={{
              background: '#ffffff',
              borderRadius: '16px',
              border: '1px solid #e2e8f0',
              boxShadow: '0 4px 20px rgba(15, 23, 42, 0.05)',
              padding: '1.75rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.5rem' }}>
              <div
                style={{
                  width: '32px',
                  height: '32px',
                  borderRadius: '8px',
                  background: '#ecfdf5',
                  color: '#059669',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  border: '1px solid #a7f3d0',
                  flexShrink: 0,
                }}
              >
                <PackageIcon size={18} />
              </div>
              <h3 style={{ fontSize: '1.25rem', fontWeight: 800, color: '#0f172a', margin: 0 }}>
                Stock Movement – Automatic Records
              </h3>
            </div>
            <div style={{ fontSize: '0.84rem', color: '#64748b', marginBottom: '1.5rem', marginLeft: '44px' }}>
              For each transfer, stock movements are recorded in both branches.
            </div>

            {/* Two Side-by-Side Panels */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))',
                gap: '1.5rem',
              }}
            >
              {/* Panel 1: Source Branch – Stock Reduce */}
              <div
                style={{
                  background: '#ffffff',
                  border: '1px solid #86efac',
                  borderRadius: '12px',
                  padding: '1.25rem',
                  boxShadow: '0 2px 10px rgba(34, 197, 94, 0.08)',
                }}
              >
                <div
                  style={{
                    fontWeight: 700,
                    color: '#15803d',
                    fontSize: '0.95rem',
                    marginBottom: '1rem',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  Source Branch – {detailedTransfer.fromBranchName} (Stock Reduce)
                </div>

                <div style={{ overflowX: 'auto', marginBottom: '1rem' }}>
                  <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
                    <thead>
                      <tr style={{ background: '#f0fdf4', color: '#166534', textAlign: 'left' }}>
                        <th style={{ padding: '0.6rem 0.8rem', borderBottom: '1px solid #dcfce7' }}>Product</th>
                        <th style={{ padding: '0.6rem 0.8rem', borderBottom: '1px solid #dcfce7', textAlign: 'center' }}>
                          Qty
                        </th>
                        <th style={{ padding: '0.6rem 0.8rem', borderBottom: '1px solid #dcfce7' }}>Type</th>
                        <th style={{ padding: '0.6rem 0.8rem', borderBottom: '1px solid #dcfce7' }}>Reference</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detailedMoves.source.length === 0 ? (
                        <tr>
                          <td colSpan={4} style={{ textAlign: 'center', padding: '1.5rem', color: '#94a3b8' }}>
                            {detailedTransfer.status === 'draft' || detailedTransfer.status === 'requested'
                              ? 'Pending dispatch. Stock moves will generate upon dispatch.'
                              : 'No source stock movements.'}
                          </td>
                        </tr>
                      ) : (
                        detailedMoves.source.map((m) => (
                          <tr key={m.id} style={{ borderBottom: '1px solid #f8fafc' }}>
                            <td style={{ padding: '0.6rem 0.8rem', fontWeight: 600, color: '#1e293b' }}>
                              {m.itemName}
                            </td>
                            <td
                              style={{
                                padding: '0.6rem 0.8rem',
                                textAlign: 'center',
                                fontWeight: 700,
                                color: '#b91c1c',
                              }}
                            >
                              -{Math.abs(m.qtyMilli / 1000)}
                            </td>
                            <td style={{ padding: '0.6rem 0.8rem', color: '#475569' }}>
                              Transfer Out
                            </td>
                            <td style={{ padding: '0.6rem 0.8rem', fontWeight: 600, color: '#334155' }}>
                              {detailedTransfer.transferNumber}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Info banner */}
                <div
                  style={{
                    background: '#eff6ff',
                    border: '1px solid #bfdbfe',
                    borderRadius: '8px',
                    padding: '0.65rem 0.85rem',
                    fontSize: '0.78rem',
                    color: '#1d4ed8',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                  }}
                >
                  <span style={{ fontSize: '1rem' }}>ⓘ</span>
                  <span>
                    Stock is reduced from source branch only after dispatch (or when transfer is marked as 'Dispatched').
                  </span>
                </div>
              </div>

              {/* Panel 2: Destination Branch – Stock Increase */}
              <div
                style={{
                  background: '#ffffff',
                  border: '1px solid #86efac',
                  borderRadius: '12px',
                  padding: '1.25rem',
                  boxShadow: '0 2px 10px rgba(34, 197, 94, 0.08)',
                }}
              >
                <div
                  style={{
                    fontWeight: 700,
                    color: '#15803d',
                    fontSize: '0.95rem',
                    marginBottom: '1rem',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  Destination Branch – {detailedTransfer.toBranchName} (Stock Increase)
                </div>

                <div style={{ overflowX: 'auto', marginBottom: '1rem' }}>
                  <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
                    <thead>
                      <tr style={{ background: '#f0fdf4', color: '#166534', textAlign: 'left' }}>
                        <th style={{ padding: '0.6rem 0.8rem', borderBottom: '1px solid #dcfce7' }}>Product</th>
                        <th style={{ padding: '0.6rem 0.8rem', borderBottom: '1px solid #dcfce7', textAlign: 'center' }}>
                          Qty
                        </th>
                        <th style={{ padding: '0.6rem 0.8rem', borderBottom: '1px solid #dcfce7' }}>Type</th>
                        <th style={{ padding: '0.6rem 0.8rem', borderBottom: '1px solid #dcfce7' }}>Reference</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detailedMoves.destination.length === 0 ? (
                        <tr>
                          <td colSpan={4} style={{ textAlign: 'center', padding: '1.5rem', color: '#94a3b8' }}>
                            {detailedTransfer.status === 'completed' || detailedTransfer.status === 'partially_received'
                              ? 'No destination stock movements recorded.'
                              : 'Pending destination receipt. Stock moves will generate upon receiving.'}
                          </td>
                        </tr>
                      ) : (
                        detailedMoves.destination.map((m) => (
                          <tr key={m.id} style={{ borderBottom: '1px solid #f8fafc' }}>
                            <td style={{ padding: '0.6rem 0.8rem', fontWeight: 600, color: '#1e293b' }}>
                              {m.itemName}
                            </td>
                            <td
                              style={{
                                padding: '0.6rem 0.8rem',
                                textAlign: 'center',
                                fontWeight: 700,
                                color: '#16a34a',
                              }}
                            >
                              +{Math.abs(m.qtyMilli / 1000)}
                            </td>
                            <td style={{ padding: '0.6rem 0.8rem', color: '#475569' }}>
                              Transfer In
                            </td>
                            <td style={{ padding: '0.6rem 0.8rem', fontWeight: 600, color: '#334155' }}>
                              {detailedTransfer.transferNumber}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Info banner */}
                <div
                  style={{
                    background: '#f0fdf4',
                    border: '1px solid #bbf7d0',
                    borderRadius: '8px',
                    padding: '0.65rem 0.85rem',
                    fontSize: '0.78rem',
                    color: '#15803d',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                  }}
                >
                  <span style={{ fontSize: '1rem' }}>✓</span>
                  <span>
                    Stock is added to destination branch only after receiving and confirming the transfer.
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          DISPATCH CONFIRMATION MODAL
          ========================================================================= */}
      {showDispatchModal && detailedTransfer && typeof document !== 'undefined' && createPortal(
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            width: '100vw',
            height: '100vh',
            background: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(6px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 99999,
            padding: '1.25rem',
            boxSizing: 'border-box',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !submittingDispatch) {
              setShowDispatchModal(false);
            }
          }}
        >
          <div
            style={{
              background: '#ffffff',
              borderRadius: '16px',
              maxWidth: '520px',
              width: '100%',
              padding: '2rem',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.35)',
              border: '1px solid #e2e8f0',
              position: 'relative',
              boxSizing: 'border-box',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '1.25rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
                <div
                  style={{
                    width: '42px',
                    height: '42px',
                    borderRadius: '12px',
                    background: isStoreManager
                      ? 'linear-gradient(135deg, #7A475B 0%, #653B4B 100%)'
                      : isSuperAdmin
                      ? 'linear-gradient(135deg, #604B61 0%, #49364A 100%)'
                      : 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
                    color: '#ffffff',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    boxShadow: isStoreManager
                      ? '0 4px 10px rgba(101, 59, 75, 0.25)'
                      : isSuperAdmin
                      ? '0 4px 10px rgba(73, 54, 74, 0.25)'
                      : '0 4px 10px rgba(99, 102, 241, 0.25)',
                    flexShrink: 0,
                  }}
                >
                  <TruckIcon size={20} />
                </div>
                <div>
                  <h3 style={{ margin: 0, color: '#0f172a', fontSize: '1.25rem', fontWeight: 800 }}>
                    Confirm Stock Dispatch
                  </h3>
                  <div style={{ fontSize: '0.82rem', color: '#64748b', marginTop: '2px' }}>
                    Transfer #{detailedTransfer.transferNumber}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowDispatchModal(false)}
                style={{
                  background: '#f1f5f9',
                  border: 'none',
                  borderRadius: '8px',
                  width: '32px',
                  height: '32px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  color: '#64748b',
                  transition: 'all 0.15s ease',
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = '#e2e8f0')}
                onMouseLeave={(e) => (e.currentTarget.style.background = '#f1f5f9')}
              >
                <XIcon size={18} />
              </button>
            </div>

            {/* Route Summary Box */}
            <div
              style={{
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '12px',
                padding: '0.85rem 1rem',
                marginBottom: '1rem',
              }}
            >
              <div style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '4px' }}>
                Dispatch Route
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 700, color: '#0f172a', fontSize: '0.9rem' }}>
                  {detailedTransfer.fromBranchName || detailedTransfer.fromBranch}
                </span>
                <span style={{ color: isStoreManager ? '#653B4B' : isSuperAdmin ? '#49364A' : '#6366f1', fontWeight: 700 }}>➔</span>
                <span style={{ fontWeight: 700, color: '#0f172a', fontSize: '0.9rem' }}>
                  {detailedTransfer.toBranchName || detailedTransfer.toBranch}
                </span>
              </div>
            </div>

            {/* Confirmation Message matching prompt spec */}
            <div
              style={{
                fontSize: '0.92rem',
                color: '#334155',
                lineHeight: '1.5',
                marginBottom: '1rem',
              }}
            >
              Are you sure you want to dispatch this stock transfer to{' '}
              <strong>{detailedTransfer.toBranchName || detailedTransfer.toBranch}</strong>? Once dispatched, the receiving branch will be able to confirm receipt.
            </div>

            {/* Warning Alert */}
            <div
              style={{
                background: '#eff6ff',
                border: '1px solid #bfdbfe',
                borderRadius: '10px',
                padding: '0.85rem 1rem',
                fontSize: '0.84rem',
                color: '#1e40af',
                marginBottom: '1.5rem',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '0.65rem',
                lineHeight: '1.45',
              }}
            >
              <AlertTriangleIcon size={18} style={{ color: '#2563eb', flexShrink: 0, marginTop: '2px' }} />
              <div>
                <strong>Stock Deduction Notice:</strong> Confirming dispatch will immediately deduct{' '}
                <strong>{detailedLines.reduce((acc, l) => acc + (l.qtyMilli / 1000), 0)} units</strong> from{' '}
                <strong>{detailedTransfer.fromBranchName || detailedTransfer.fromBranch}</strong> live inventory ledger and transition the status to{' '}
                <span style={{ fontWeight: 700, color: '#1d4ed8' }}>In Transit</span>.
              </div>
            </div>

            {/* Actions: Go Back and Confirm Dispatch */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', alignItems: 'center' }}>
              <button
                type="button"
                disabled={submittingDispatch}
                onClick={() => setShowDispatchModal(false)}
                style={{
                  background: '#ffffff',
                  border: '1px solid #cbd5e1',
                  color: '#475569',
                  padding: '0.6rem 1.25rem',
                  borderRadius: '8px',
                  fontWeight: 600,
                  fontSize: '0.86rem',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = '#f8fafc')}
                onMouseLeave={(e) => (e.currentTarget.style.background = '#ffffff')}
              >
                Go Back
              </button>
              <button
                type="button"
                className="stock-transfer-btn-confirm-dispatch"
                disabled={submittingDispatch}
                onClick={handleConfirmDispatch}
                style={{
                  background: isStoreManager
                    ? 'linear-gradient(135deg, #7A475B 0%, #653B4B 100%)'
                    : isSuperAdmin
                    ? '#49364A'
                    : 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
                  color: '#ffffff',
                  border: 'none',
                  padding: '0.6rem 1.4rem',
                  borderRadius: '8px',
                  fontWeight: 700,
                  fontSize: '0.88rem',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                  cursor: submittingDispatch ? 'not-allowed' : 'pointer',
                  boxShadow: isStoreManager
                    ? '0 4px 12px rgba(101, 59, 75, 0.3)'
                    : isSuperAdmin
                    ? '0 4px 12px rgba(73, 54, 74, 0.35)'
                    : '0 4px 12px rgba(99, 102, 241, 0.3)',
                  transition: 'all 0.15s ease',
                  opacity: submittingDispatch ? 0.7 : 1,
                }}
              >
                <TruckIcon size={16} />
                <span>{submittingDispatch ? 'Dispatching...' : 'Confirm Dispatch'}</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* =========================================================================
          CANCEL STOCK TRANSFER CONFIRMATION MODAL
          ========================================================================= */}
      {showCancelModal && detailedTransfer && typeof document !== 'undefined' && createPortal(
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            width: '100vw',
            height: '100vh',
            background: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(6px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 99999,
            padding: '1.25rem',
            boxSizing: 'border-box',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !submittingCancel) {
              setShowCancelModal(false);
            }
          }}
        >
          <div
            style={{
              background: '#ffffff',
              borderRadius: '16px',
              maxWidth: '460px',
              width: '100%',
              padding: '1.75rem',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.35)',
              border: '1px solid #e2e8f0',
              position: 'relative',
              boxSizing: 'border-box',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '1.15rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
                <div
                  style={{
                    width: '42px',
                    height: '42px',
                    borderRadius: '12px',
                    background: '#fef2f2',
                    border: '1px solid #fecaca',
                    color: '#dc2626',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    boxShadow: '0 4px 10px rgba(220, 38, 38, 0.15)',
                    flexShrink: 0,
                  }}
                >
                  <AlertTriangleIcon size={20} />
                </div>
                <div>
                  <h3 style={{ margin: 0, color: '#0f172a', fontSize: '1.2rem', fontWeight: 800 }}>
                    Cancel Stock Transfer?
                  </h3>
                  <div style={{ fontSize: '0.82rem', color: '#64748b', marginTop: '2px' }}>
                    Transfer #{detailedTransfer.transferNumber}
                  </div>
                </div>
              </div>

              <button
                type="button"
                disabled={submittingCancel}
                onClick={() => setShowCancelModal(false)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  fontSize: '1.4rem',
                  lineHeight: '1',
                  color: '#94a3b8',
                  cursor: submittingCancel ? 'not-allowed' : 'pointer',
                  padding: '4px 8px',
                  borderRadius: '6px',
                  transition: 'color 0.15s ease',
                }}
                onMouseEnter={(e) => (e.currentTarget.style.color = '#334155')}
                onMouseLeave={(e) => (e.currentTarget.style.color = '#94a3b8')}
                title="Close"
              >
                ✕
              </button>
            </div>

            {/* Transfer Summary Pill */}
            <div
              style={{
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '0.75rem 1rem',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: '1.15rem',
                fontSize: '0.86rem',
              }}
            >
              <span style={{ fontWeight: 600, color: '#334155' }}>Route</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <span style={{ fontWeight: 700, color: '#0f172a' }}>
                  {detailedTransfer.fromBranchName || detailedTransfer.fromBranch}
                </span>
                <span style={{ color: '#94a3b8', fontWeight: 700 }}>➔</span>
                <span style={{ fontWeight: 700, color: '#0f172a' }}>
                  {detailedTransfer.toBranchName || detailedTransfer.toBranch}
                </span>
              </div>
            </div>

            {/* Confirmation Message matching prompt spec */}
            <div
              style={{
                fontSize: '0.92rem',
                color: '#475569',
                lineHeight: '1.55',
                marginBottom: '1.5rem',
              }}
            >
              Are you sure you want to cancel this stock transfer? This action cannot be undone.
            </div>

            {/* Actions: Keep Transfer and Yes, Cancel Transfer */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', alignItems: 'center' }}>
              <button
                type="button"
                disabled={submittingCancel}
                onClick={() => setShowCancelModal(false)}
                style={{
                  background: '#ffffff',
                  border: '1px solid #cbd5e1',
                  color: '#475569',
                  padding: '0.65rem 1.25rem',
                  borderRadius: '8px',
                  fontWeight: 600,
                  fontSize: '0.88rem',
                  cursor: submittingCancel ? 'not-allowed' : 'pointer',
                  transition: 'all 0.15s ease',
                }}
                onMouseEnter={(e) => {
                  if (!submittingCancel) e.currentTarget.style.background = '#f8fafc';
                }}
                onMouseLeave={(e) => {
                  if (!submittingCancel) e.currentTarget.style.background = '#ffffff';
                }}
              >
                Keep Transfer
              </button>
              <button
                type="button"
                disabled={submittingCancel}
                onClick={handleConfirmCancelTransfer}
                style={{
                  background: '#dc2626',
                  color: '#ffffff',
                  border: 'none',
                  padding: '0.65rem 1.35rem',
                  borderRadius: '8px',
                  fontWeight: 700,
                  fontSize: '0.88rem',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                  cursor: submittingCancel ? 'not-allowed' : 'pointer',
                  boxShadow: '0 4px 12px rgba(220, 38, 38, 0.3)',
                  transition: 'all 0.15s ease',
                  opacity: submittingCancel ? 0.7 : 1,
                }}
                onMouseEnter={(e) => {
                  if (!submittingCancel) e.currentTarget.style.background = '#b91c1c';
                }}
                onMouseLeave={(e) => {
                  if (!submittingCancel) e.currentTarget.style.background = '#dc2626';
                }}
              >
                {submittingCancel ? 'Cancelling Transfer...' : 'Yes, Cancel Transfer'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* =========================================================================
          RECEIVE STOCK MODAL (FULL / PARTIAL WITH DISCREPANCY REASONS)
          ========================================================================= */}
      {showReceiveModal && detailedTransfer && typeof document !== 'undefined' && createPortal(
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            width: '100vw',
            height: '100vh',
            background: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(6px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 99999,
            padding: '1.25rem',
            boxSizing: 'border-box',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !submittingReceive) {
              setShowReceiveModal(false);
            }
          }}
        >
          <div
            style={{
              background: '#ffffff',
              borderRadius: '16px',
              maxWidth: '780px',
              width: '100%',
              padding: '2rem',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.35)',
              border: '1px solid #e2e8f0',
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              boxSizing: 'border-box',
              position: 'relative',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                <div
                  style={{
                    width: '38px',
                    height: '38px',
                    borderRadius: '10px',
                    background: '#dcfce7',
                    color: '#15803d',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <CheckCircleIcon size={20} />
                </div>
                <div>
                  <h3 style={{ margin: 0, color: '#0f172a', fontSize: '1.25rem', fontWeight: 800 }}>
                    Receive Stock – {detailedTransfer.transferNumber}
                  </h3>
                  <div style={{ fontSize: '0.82rem', color: '#64748b', marginTop: '2px' }}>
                    Confirm physical arrival of goods into branch warehouse
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowReceiveModal(false)}
                style={{
                  background: '#f1f5f9',
                  border: 'none',
                  borderRadius: '8px',
                  width: '32px',
                  height: '32px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  color: '#64748b',
                }}
              >
                <XIcon size={18} />
              </button>
            </div>

            {/* Destination Branch Notice Banner */}
            <div
              style={{
                background: '#eff6ff',
                border: '1px solid #bfdbfe',
                borderRadius: '10px',
                padding: '0.75rem 1rem',
                fontSize: '0.84rem',
                color: '#1e40af',
                marginBottom: '1.25rem',
                display: 'flex',
                alignItems: 'center',
                gap: '0.6rem',
              }}
            >
              <TruckIcon size={18} style={{ color: '#2563eb', flexShrink: 0 }} />
              <div>
                Receiving at destination: <strong style={{ color: '#0f172a' }}>{detailedTransfer.toBranchName || detailedTransfer.toBranch}</strong>.
                Verified quantities will be credited directly to this branch's inventory ledger.
              </div>
            </div>

            {/* Products / sizes that are new to the receiving branch */}
            {receiveNewItems.length > 0 && (() => {
              const cats = [...new Set(receiveNewItems.flatMap((n) => n.missingCategories || []))];
              const branchLabel = detailedTransfer.toBranchName || detailedTransfer.toBranch;
              const priceInput = (idx: number, field: 'cost' | 'price' | 'mrp', placeholder: string) => (
                <input
                  type="number"
                  min="0"
                  step="any"
                  className="form-input"
                  placeholder={placeholder}
                  value={receiveNewItems[idx][field]}
                  onChange={(e) => {
                    const val = e.target.value;
                    setReceiveNewItems((prev) => prev.map((n, i) => (i === idx ? { ...n, [field]: val } : n)));
                  }}
                  style={{ width: '100%', height: '34px', borderRadius: '6px', border: '1px solid #cbd5e1', textAlign: 'right', padding: '0 0.5rem', boxSizing: 'border-box', fontWeight: 600 }}
                />
              );
              return (
                <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '10px', padding: '0.9rem 1rem', marginBottom: '1.25rem' }}>
                  <div style={{ fontWeight: 800, color: '#92400e', fontSize: '0.92rem' }}>
                    {receiveNewItems.length} new product{receiveNewItems.length !== 1 ? 's' : ''} for {branchLabel}
                  </div>
                  <div style={{ fontSize: '0.8rem', color: '#78350f', marginTop: '4px', lineHeight: 1.45 }}>
                    These are not in this store yet. Receiving will create them with <strong>new barcodes for this store</strong>.
                    Print and stick the new labels before selling. Check the prices below.
                  </div>
                  {cats.length > 0 && (
                    <div style={{ fontSize: '0.8rem', color: '#78350f', marginTop: '6px' }}>
                      Categories that will be created in this store: <strong>{cats.join(', ')}</strong>
                    </div>
                  )}
                  <div style={{ overflowX: 'auto', marginTop: '0.75rem', border: '1px solid #fde68a', borderRadius: '8px', background: '#ffffff' }}>
                    <table className="table" style={{ width: '100%', fontSize: '0.83rem', borderCollapse: 'collapse' }}>
                      <thead>
                        <tr style={{ background: '#fef3c7', textAlign: 'left', color: '#78350f' }}>
                          <th style={{ padding: '0.55rem 0.75rem', fontWeight: 700 }}>Product</th>
                          <th style={{ padding: '0.55rem 0.75rem', fontWeight: 700, width: '110px' }}>Cost ₹</th>
                          <th style={{ padding: '0.55rem 0.75rem', fontWeight: 700, width: '110px' }}>Selling ₹ *</th>
                          <th style={{ padding: '0.55rem 0.75rem', fontWeight: 700, width: '110px' }}>MRP ₹</th>
                        </tr>
                      </thead>
                      <tbody>
                        {receiveNewItems.map((n, idx) => (
                          <tr key={n.lineId} style={{ borderTop: '1px solid #fef3c7' }}>
                            <td style={{ padding: '0.55rem 0.75rem' }}>
                              <div style={{ fontWeight: 700, color: '#1e293b' }}>{n.itemName}</div>
                              <div style={{ fontSize: '0.72rem', color: '#92400e', marginTop: '2px' }}>
                                {n.isNewProduct ? 'New product' : 'New size for an existing product'} • new barcode
                              </div>
                            </td>
                            <td style={{ padding: '0.55rem 0.75rem' }}>{priceInput(idx, 'cost', '0')}</td>
                            <td style={{ padding: '0.55rem 0.75rem' }}>{priceInput(idx, 'price', 'Price')}</td>
                            <td style={{ padding: '0.55rem 0.75rem' }}>{priceInput(idx, 'mrp', '—')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}

            {/* Table of items to receive */}
            <div style={{ overflowX: 'auto', marginBottom: '1.5rem', maxHeight: '360px', border: '1px solid #e2e8f0', borderRadius: '10px' }}>
              <table className="table" style={{ width: '100%', fontSize: '0.85rem', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', textAlign: 'left', color: '#475569' }}>
                    <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>Product</th>
                    <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', textAlign: 'center', fontWeight: 700 }}>Dispatched</th>
                    <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', textAlign: 'center', width: '140px', fontWeight: 700 }}>Received Qty</th>
                    <th style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>Shortage / Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {receiveLines.map((line, idx) => {
                    const shortage = line.dispatchedQty - line.receivedQty;
                    const hasShortage = shortage > 0;
                    return (
                      <tr key={line.lineId} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '0.75rem 1rem' }}>
                          <div style={{ fontWeight: 700, color: '#1e293b' }}>{line.itemName}</div>
                          <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '2px' }}>
                            Standard transfer item
                          </div>
                        </td>
                        <td style={{ padding: '0.75rem 1rem', textAlign: 'center' }}>
                          <span style={{ background: '#f1f5f9', color: '#334155', padding: '3px 8px', borderRadius: '6px', fontWeight: 700, fontSize: '0.85rem' }}>
                            {line.dispatchedQty} {line.unit}
                          </span>
                        </td>
                        <td style={{ padding: '0.75rem 1rem', textAlign: 'center' }}>
                          <input
                            type="number"
                            min="0"
                            max={line.dispatchedQty}
                            step="any"
                            className="form-input"
                            value={line.receivedQty}
                            onChange={(e) => {
                              const val = parseFloat(e.target.value) || 0;
                              setReceiveLines((prev) =>
                                prev.map((item, i) => (i === idx ? { ...item, receivedQty: val } : item))
                              );
                            }}
                            style={{
                              width: '100%',
                              textAlign: 'center',
                              fontWeight: 800,
                              fontSize: '0.92rem',
                              height: '38px',
                              borderRadius: '8px',
                              border: hasShortage ? '2px solid #f59e0b' : '1px solid #cbd5e1',
                              boxSizing: 'border-box',
                            }}
                          />
                        </td>
                        <td style={{ padding: '0.75rem 1rem' }}>
                          {hasShortage ? (
                            <div>
                              <span
                                style={{
                                  fontSize: '0.74rem',
                                  color: '#b45309',
                                  background: '#fef3c7',
                                  border: '1px solid #fde68a',
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  fontWeight: 700,
                                  display: 'inline-block',
                                  marginBottom: '4px',
                                }}
                              >
                                Shortage: {shortage} {line.unit}
                              </span>
                              <input
                                type="text"
                                className="form-input"
                                placeholder="Reason (e.g. Broken in transit)"
                                value={line.discrepancyReason}
                                onChange={(e) => {
                                  const rText = e.target.value;
                                  setReceiveLines((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, discrepancyReason: rText } : item
                                    )
                                  );
                                }}
                                style={{
                                  fontSize: '0.8rem',
                                  width: '100%',
                                  height: '32px',
                                  borderRadius: '6px',
                                  border: '1px solid #cbd5e1',
                                  boxSizing: 'border-box',
                                  padding: '0 0.5rem',
                                }}
                              />
                            </div>
                          ) : (
                            <span
                              style={{
                                color: '#15803d',
                                background: '#dcfce7',
                                border: '1px solid #bbf7d0',
                                padding: '3px 8px',
                                borderRadius: '6px',
                                fontSize: '0.78rem',
                                fontWeight: 700,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                              }}
                            >
                              ✓ Full Receipt
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Modal Actions */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={submittingReceive}
                onClick={() => setShowReceiveModal(false)}
                style={{
                  background: '#ffffff',
                  border: '1px solid #cbd5e1',
                  color: '#475569',
                  padding: '0.6rem 1.15rem',
                  borderRadius: '8px',
                  fontWeight: 600,
                  fontSize: '0.86rem',
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submittingReceive}
                onClick={handleSubmitReceipt}
                style={{
                  background: 'linear-gradient(135deg, #16a34a 0%, #15803d 100%)',
                  color: '#ffffff',
                  border: 'none',
                  padding: '0.6rem 1.4rem',
                  borderRadius: '8px',
                  fontWeight: 700,
                  fontSize: '0.88rem',
                  cursor: 'pointer',
                  boxShadow: '0 2px 8px rgba(22, 163, 74, 0.35)',
                }}
              >
                {submittingReceive
                  ? 'Processing Receipt...'
                  : receiveNewItems.length > 0
                    ? '✓ Create Products & Receive Stock'
                    : '✓ Confirm Stock Receipt'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
