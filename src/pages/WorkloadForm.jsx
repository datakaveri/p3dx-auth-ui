import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useOutletContext } from "react-router-dom";
import {
  previewContract, runTeeJob, editContract, listWorkloads, /* startTeeSession, */ getTeeSessionStatus,
  downloadTeeSessionOutput, terminateTeeSession, getContractSignatures, getLiveContract,
} from "../api/workloads";
import {
  listAvailableDatasets, listAvailableInfrastructure, getInfrastructureDetails,
} from "../api/roleRequests";
import { listFlDatasets } from "../api/auth";
import ContractPreviewModal from "../components/ContractPreviewModal";
import TeeJobProgress from "../components/TeeJobProgress";
import {
  Database, Search, Server, Play, X, HardDrive, FileText, ChevronDown, ShieldCheck,
  CheckCircle2, AlertCircle, Download, Loader2, RefreshCw, Square, Cpu,
} from "lucide-react";

// How often to poll gov_layer for the TEE session's status once started.
const TEE_SESSION_POLL_MS = 5000;

// Statuses where the session is still in flight and worth polling.
const TEE_SESSION_ACTIVE = new Set(["provisioning", "attesting", "running"]);

// TEE only: the workload to run inside the enclave comes from gov_layer's
// catalogue (services.KnownWorkloads, via GET /workloads). The
// selected id is sent as workloadId (workload_id) and lands in the contract's
// workload.id.

const TEE_SESSION_LABELS = {
  provisioning: "Starting the confidential VM (cold boot can take a minute)…",
  attesting: "Verifying TEE attestation…",
  running: "Running anonymisation in the enclave…",
};

// One field row in the infra details panel — skips rendering when there's
// nothing to show, so absent/unregistered fields (e.g. GPU today) collapse
// away instead of leaving an empty value.
function DetailField({ label, value }) {
  if (value === undefined || value === null || value === "") return null;
  return (
    <div>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
    </div>
  );
}

// Expanded detail panel for one infra row — the registered platform/capacity/
// attestation info behind `infra`'s summary row. `details` is the
// `rules.infrastructure` block from getInfrastructureDetails, or null if
// nothing more was registered.
function InfraDetails({ infra, details }) {
  const platform = details?.platform || {};
  const capacity = details?.capacity || {};
  const attestation = details?.attestation || {};
  const provider = infra.provider || platform.provider;

  return (
    <>
      <div className="grid">
        <DetailField label="Cloud Provider" value={provider ? provider.toUpperCase() : "Not specified"} />
        <DetailField label="Region" value={infra.region || "Not specified"} />
        <DetailField label="Deployment Model" value={platform.deployment_model} />
        <DetailField label="Execution Environment" value={platform.execution_environment} />
        <DetailField label="CPU" value={capacity.cpu_cores ? `${capacity.cpu_cores} vCPU` : "Not specified"} />
        <DetailField label="RAM" value={capacity.ram_mb ? `${(capacity.ram_mb / 1024).toFixed(1)} GB` : "Not specified"} />
        <DetailField label="GPU" value={capacity.gpu || "Not specified"} />
        <DetailField label="Storage" value={capacity.storage_gb ? `${capacity.storage_gb} GB` : undefined} />
        <DetailField label="Node Count" value={capacity.node_count} />
        <DetailField label="SGX Nodes" value={capacity.sgx_node_count} />
        <DetailField label="Max Concurrent Jobs" value={capacity.max_concurrent_jobs} />
      </div>
      <div style={{ marginTop: 10 }}>
        <div className="label">Attestation</div>
        {attestation.required ? (
          <span className="cpm-badge cpm-badge--signed">
            <ShieldCheck size={12} /> Required{attestation.service ? ` · ${attestation.service}` : ""}
          </span>
        ) : (
          <span className="cpm-badge cpm-badge--pending">Not required</span>
        )}
      </div>
      {!details && (
        <div style={{ marginTop: 10, fontSize: 12, color: "var(--text-light)" }}>
          No additional details registered for this infrastructure.
        </div>
      )}
    </>
  );
}

export default function WorkloadForm() {
  const { isAdmin, token } = useOutletContext();
  const navigate = useNavigate();
  const location = useLocation();

  const returnTo = location.state?.returnTo || "/app/services/fl";
  // FL vs SMPC is chosen on the dashboard the user came from, not here.
  const technique = location.state?.technique;
  // Infrastructure selection (InfraCat): SMPC needs exactly 2; TEE may pick
  // 1 (the provider whose cloud runs the TEE). Spider/FL never show it.
  const isSMPCTechnique = technique === "SMPC";
  // Workload selection only applies to TEE — exactly one is required.
  const isTEETechnique = technique === "TEE";
  const infraCap = isSMPCTechnique ? 2 : 1;
  // FL: the output owner picks datasets here, then continues to the FL
  // configuration page with them (no contract is generated from here).
  const isFLTechnique = technique === "FL";

  // Redirect admins
  useEffect(() => {
    if (isAdmin) navigate("/app/admin", { replace: true });
  }, [isAdmin]);

  // Catalogue state
  // SMPC/TEE only: which catalogue tab is active ("dataset" | "infra" for
  // SMPC, "dataset" | "workload" for TEE). FL never sees tabs at all.
  const [activeTab, setActiveTab] = useState("dataset");
  const showInfraTab = (isSMPCTechnique || isTEETechnique) && activeTab === "infra";
  const showWorkloadTab = isTEETechnique && activeTab === "workload";
  // Each tab keeps its own independent search term.
  const [datasetSearchQuery, setDatasetSearchQuery] = useState("");
  const [infraSearchQuery, setInfraSearchQuery] = useState("");
  // Any number >= 1 of datasets may be selected (was a single scalar id).
  // FL "Change Datasets" comes back here with the current selection.
  const [selectedDatasetIds, setSelectedDatasetIds] = useState(() => location.state?.selectedDatasetIds || []);
  // TEE only: single selection from the workload catalogue (null until picked).
  const [workloads, setWorkloads] = useState([]);
  const [workloadsError, setWorkloadsError] = useState(null);
  const [selectedWorkloadId, setSelectedWorkloadId] = useState(null);
  // TEE: the consumer's stated purpose of processing, carried into the
  // contract and shown to data providers in their DPDP consent notice.
  const [purpose, setPurpose] = useState("");
  const selectedWorkload = workloads.find(w => w.id === selectedWorkloadId) || null;
  const loadWorkloads = () => {
    if (!token || technique !== "TEE") return;
    setWorkloadsError(null);
    listWorkloads(token)
      .then(list => setWorkloads(list))
      .catch(err => setWorkloadsError(err.message || "Failed to load workloads"));
  };
  useEffect(loadWorkloads, [token, technique]);

  // Real, registered datasets (from APD via aaa's /available-datasets) — each
  // a {id, name} pair (id is the real item_id a by-item policy lookup needs;
  // name is what's shown). No catalogue metadata (category/description/
  // size/etc.) exists for these yet.
  const [datasetList, setDatasetList] = useState([]);
  const [datasetsLoading, setDatasetsLoading] = useState(true);
  const [datasetsError, setDatasetsError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    async function loadDatasets() {
      setDatasetsLoading(true);
      setDatasetsError(null);
      try {
        if (isFLTechnique) {
          // FL lists only datasets whose provider is set up for FL (has
          // infrastructure), shown by name only; `fl` keeps the full entry
          // (provider, vCPUs) for the FL configuration page.
          const data = await listFlDatasets(token);
          if (!cancelled) {
            setDatasetList((data?.datasets || [])
              .filter(d => d.fl_ready)
              .map(d => ({ id: d.dataset_id, name: d.dataset_name, fl: d })));
          }
          return;
        }
        const data = await listAvailableDatasets(token);
        if (!cancelled) {
          setDatasetList(Array.isArray(data?.datasets) ? data.datasets : []);
        }
      } catch (err) {
        if (!cancelled) setDatasetsError(err.message || "Failed to load datasets");
      } finally {
        if (!cancelled) setDatasetsLoading(false);
      }
    }
    if (token) loadDatasets();
    return () => { cancelled = true; };
  }, [token, isFLTechnique]);

  // Infrastructure Catalogue (InfraCat) — registered infra-provider policies,
  // SMPC only. Mirrors the dataset-loading effect above.
  // Exactly 2 infra providers are required (SMPC): a compute job now always
  // runs across two selected infrastructures, no more, no fewer.
  const [selectedInfraIds, setSelectedInfraIds] = useState([]);
  const [infraList, setInfraList] = useState([]);
  const [infraLoading, setInfraLoading] = useState(true);
  const [infraError, setInfraError] = useState(null);
  // Which infra rows have their "expand for details" panel open — independent
  // of selectedInfraIds, so a user can compare several without picking them.
  const [expandedInfraIds, setExpandedInfraIds] = useState(new Set());
  // Lazily-fetched, per-item detail cache: { [item_id]: { loading?, data?, error? } }.
  const [infraDetailsCache, setInfraDetailsCache] = useState({});

  useEffect(() => {
    if (!isSMPCTechnique && !isTEETechnique) return undefined;
    let cancelled = false;
    async function loadInfrastructure() {
      setInfraLoading(true);
      setInfraError(null);
      try {
        const data = await listAvailableInfrastructure(token);
        if (!cancelled) {
          setInfraList(Array.isArray(data?.infrastructure) ? data.infrastructure : []);
        }
      } catch (err) {
        if (!cancelled) setInfraError(err.message || "Failed to load infrastructure");
      } finally {
        if (!cancelled) setInfraLoading(false);
      }
    }
    if (token) loadInfrastructure();
    return () => { cancelled = true; };
  }, [isSMPCTechnique, isTEETechnique, token]);

  // Workload state
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState(null);
  const [generatedContract, setGeneratedContract] = useState(null);
  const [showContractPreview, setShowContractPreview] = useState(false);

  // TEE session lifecycle: null (not started) | { sessionId, status, error }
  // status: "provisioning"|"attesting"|"running"|"complete"|"failed"|"terminated"
  const [teeSession, setTeeSession] = useState(null);
  const [datasetUrl, setDatasetUrl] = useState("");
  const [isStartingRun, setIsStartingRun] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isTerminating, setIsTerminating] = useState(false);
  const [downloadError, setDownloadError] = useState(null);
  // Run TEE's coordinator job: null | { job, subContract } | { error }
  const [teeJob, setTeeJob] = useState(null);
  // TEE and SMPC: each data provider must sign the generated contract's hash
  // before a run is allowed (gov_layer enforces this too).
  const [signatureStatus, setSignatureStatus] = useState(null);
  const [signatureError, setSignatureError] = useState(null);
  // Set when a data provider sets their consent expiry: gov_layer updates
  // the stored contract, which the signature poll below picks up.
  const [consentExpiryNotice, setConsentExpiryNotice] = useState(null);
  const generatedContractRef = useRef(null);
  generatedContractRef.current = generatedContract;
  const needsSignatures = technique === "TEE" || technique === "SMPC";
  const allSigned = !needsSignatures || signatureStatus?.tee === "can run";
  // TEE: the consumer can edit the generated contract (workload, dates,
  // dataset fields) in place, even after signing. gov_layer accepts the edit
  // as an amendment, so the providers don't re-sign and the run goes ahead
  // with the edited details.
  const [contractEdited, setContractEdited] = useState(false);

  // Filtered lists
  const filteredDatasetList = useMemo(() => {
    const q = datasetSearchQuery.toLowerCase();
    // return datasetList.filter(d => !q || d.name.toLowerCase().includes(q));
    return datasetList.filter(d => !q || d.name.toLowerCase().includes(q) || (d.provider || "").toLowerCase().includes(q));
  }, [datasetList, datasetSearchQuery]);

  const filteredInfraList = useMemo(() => {
    const q = infraSearchQuery.toLowerCase();
    return infraList.filter(infra => {
      if (!q) return true;
      const haystack = `${infra.name || ""} ${infra.region || ""} ${infra.item_id || ""}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [infraList, infraSearchQuery]);

  // Toggle (add/remove), mirroring FederatedLearning.jsx's toggleProvider —
  // any number of datasets may be selected.
  const handleDatasetSelect = (id) => {
    setSelectedDatasetIds(prev =>
      prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
    );
  };

  const selectedDatasets = useMemo(
    () => datasetList.filter(d => selectedDatasetIds.includes(d.id)),
    [datasetList, selectedDatasetIds]
  );

  // Same toggle shape as datasets, but capped at exactly 2 — a 3rd click
  // while 2 are already selected is a no-op (the select button also
  // disables itself once the cap is reached; see the infra list below).
  const handleInfraSelect = (itemId) => {
    setSelectedInfraIds(prev => {
      if (prev.includes(itemId)) return prev.filter(x => x !== itemId);
      if (prev.length >= infraCap) return prev;
      return [...prev, itemId];
    });
  };

  const toggleInfraDetails = (itemId) => {
    setExpandedInfraIds(prev => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId); else next.add(itemId);
      return next;
    });
    // Fetch once per item, on first expand — re-toggling reuses the cache.
    if (infraDetailsCache[itemId] !== undefined) return;
    setInfraDetailsCache(prev => ({ ...prev, [itemId]: { loading: true } }));
    getInfrastructureDetails(token, itemId)
      .then(res => {
        setInfraDetailsCache(prev => ({ ...prev, [itemId]: { data: res?.infrastructure || null } }));
      })
      .catch(err => {
        setInfraDetailsCache(prev => ({ ...prev, [itemId]: { error: err.message || "Failed to load details" } }));
      });
  };

  const selectedInfras = useMemo(
    () => infraList.filter(i => selectedInfraIds.includes(i.item_id)),
    [infraList, selectedInfraIds]
  );

  const handleGenerateContract = async () => {
    if (selectedDatasetIds.length === 0 || !technique) return;
    if (isSMPCTechnique && selectedInfraIds.length !== 2) return;
    if (isTEETechnique && !selectedWorkloadId) return;
    // if (isTEETechnique && !purpose.trim()) return; // purpose is optional for now
    setError(null);
    setGeneratedContract(null);
    setConsentExpiryNotice(null);
    setContractEdited(false);
    setSignatureStatus(null);
    setSignatureError(null);
    setTeeSession(null);
    setDownloadError(null);
    setTeeJob(null);
    setIsGenerating(true);
    try {
      if (!token) throw new Error("MISSING_AUTH_TOKEN");
      const res = await previewContract(token, {
        datasets: selectedDatasets.map(d => ({ datasetId: d.id, datasetName: d.name })),
        technique,
        infraIds: selectedInfraIds,
        ...(isTEETechnique ? { workloadId: selectedWorkloadId, ...(purpose.trim() ? { purpose: purpose.trim() } : {}) } : {}),
      });
      const contract = res?.contract || null;
      setGeneratedContract(contract);
      // Policies set on the "Upload Dataset" page can carry a data URL for the
      // dataset — prefill the run form with it so the consumer doesn't have
      // to re-type a URL the provider already declared. With multiple
      // datasets selected there's no single "the" data URL for the run
      // form below, so take the first one (same as the first selected
      // dataset feeding startTeeSession further down).
      setDatasetUrl(contract?.parties?.data_providers?.[0]?.dataset_url || "");
    } catch (err) {
      setError(err.message || "Consent request generation failed");
    } finally {
      setIsGenerating(false);
    }
  };

  // Run TEE: gov_layer builds the CreateJob sub-contract from this contract and
  // runs grpcurl against the Kata coordinator. The old Azure confidential-VM
  // session call is kept commented out below.
  const handleRunTee = async () => {
    if (!generatedContract?.contract_id) return;
    setTeeJob(null);
    setIsStartingRun(true);
    try {
      const res = await runTeeJob(token, generatedContract.contract_id);
      setTeeJob({ job: res.job || {}, subContract: res.subContract });
    } catch (err) {
      setTeeJob({ error: err.message || "Run TEE failed" });
    } finally {
      setIsStartingRun(false);
    }
    // if (!datasetUrl) return;
    // setDownloadError(null);
    // setIsStartingRun(true);
    // try {
    //   const res = await startTeeSession(token, {
    //     datasetUrl,
    //     // TEE session run is still single-dataset — use the first selected
    //     // one, matching datasetUrl's own "first dataset" fallback above.
    //     datasetId: selectedDatasetIds[0],
    //     datasetName: selectedDatasets[0]?.name,
    //     contractId: generatedContract?.contract_id,
    //   });
    //   setTeeSession({ sessionId: res.sessionId, status: res.status || "provisioning", error: null });
    // } catch (err) {
    //   setTeeSession({ sessionId: null, status: "failed", error: err.message || "Failed to start TEE session" });
    // } finally {
    //   setIsStartingRun(false);
    // }
  };

  // Called by the preview popup's Edit/Save; errors propagate to the popup.
  const handleSaveContractEdit = async changes => {
    if (!generatedContract?.contract_id) return;
    const res = await editContract(token, generatedContract.contract_id, changes);
    if (res?.contract) setGeneratedContract(res.contract);
    setContractEdited(true);
    setTeeJob(null);
    try {
      setSignatureStatus(await getContractSignatures(token, generatedContract.contract_id));
    } catch {
      // the polled status is only informational here
    }
  };

  const handleDownloadResult = async () => {
    if (!teeSession?.sessionId) return;
    setDownloadError(null);
    setIsDownloading(true);
    try {
      await downloadTeeSessionOutput(token, teeSession.sessionId);
    } catch (err) {
      setDownloadError(err.message || "Download failed");
    } finally {
      setIsDownloading(false);
    }
  };

  const handleTerminate = async () => {
    if (!teeSession?.sessionId) return;
    setIsTerminating(true);
    try {
      await terminateTeeSession(token, teeSession.sessionId);
      setTeeSession(prev => (prev ? { ...prev, status: "terminated" } : prev));
    } catch (err) {
      setDownloadError(err.message || "Terminate failed");
    } finally {
      setIsTerminating(false);
    }
  };

  // TEE/SMPC: poll which data providers have signed the generated contract, until
  // all have (gov_layer re-verifies each against the provider's Keycloak key).
  const contractIdForSignatures = needsSignatures ? generatedContract?.contract_id : null;
  useEffect(() => {
    if (!contractIdForSignatures || !token) return undefined;
    let cancelled = false;
    let timer;
    const poll = async () => {
      try {
        const status = await getContractSignatures(token, contractIdForSignatures);
        if (cancelled) return;
        setSignatureStatus(status);
        setSignatureError(null);
        // Pick up consent expiries data providers set after generation.
        try {
          const live = await getLiveContract(token, contractIdForSignatures);
          if (!cancelled && live && consentExpiryKey(live) !== consentExpiryKey(generatedContractRef.current)) {
            setGeneratedContract(live);
            const until = live.validity?.valid_until;
            setConsentExpiryNotice(until
              ? `A data provider brought consent to an end on ${new Date(until).toLocaleString()}`
                + " — the consent request was updated and re-sent to the data providers for signature."
              : null);
          }
        } catch {
          // keep showing the contract as generated
        }
        if (status?.tee === "can run") return;
      } catch (err) {
        if (cancelled) return;
        setSignatureError(err.message || "Failed to check signatures");
      }
      timer = setTimeout(poll, 5000);
    };
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [contractIdForSignatures, token]);

  // Poll gov_layer for the session's status while it's still in flight.
  useEffect(() => {
    if (!teeSession?.sessionId || !TEE_SESSION_ACTIVE.has(teeSession.status)) return undefined;
    const interval = setInterval(async () => {
      try {
        const status = await getTeeSessionStatus(token, teeSession.sessionId);
        setTeeSession(prev =>
          prev?.sessionId === status.sessionId
            ? { ...prev, status: status.status, error: status.error || null }
            : prev
        );
      } catch {
        // Transient poll failure — keep retrying on the next tick.
      }
    }, TEE_SESSION_POLL_MS);
    return () => clearInterval(interval);
  }, [teeSession?.sessionId, teeSession?.status, token]);

  const canRun = selectedDatasetIds.length > 0 && technique
    && (!isSMPCTechnique || selectedInfraIds.length === 2)
    && (!isTEETechnique || !!selectedWorkloadId); // purpose no longer required: && !!purpose.trim()
  const missingItems = [];
  if (selectedDatasetIds.length === 0) missingItems.push("at least one dataset");
  if (isSMPCTechnique && selectedInfraIds.length !== 2) {
    missingItems.push(`exactly 2 infrastructure providers (${selectedInfraIds.length} selected)`);
  }
  if (isTEETechnique && !selectedWorkloadId) missingItems.push("a workload");
  // if (isTEETechnique && !purpose.trim()) missingItems.push("the purpose of processing");
  if (!technique) missingItems.push("service (go back to Services and start from SMPC or Anonymization)");

  return (
    <div className="cat-layout">
      {/* Left sidebar */}
      <aside className="cat-sidebar">
        <div className="cat-sidebar__header">
          {showInfraTab ? <HardDrive size={16} /> : showWorkloadTab ? <Cpu size={16} /> : <Database size={16} />}
          <span>{showInfraTab ? "Infrastructure" : showWorkloadTab ? "Workloads" : "Datasets"}</span>
        </div>
        <div className="cat-sidebar__nav" style={{ padding: "10px 14px", fontSize: 13, color: "var(--text-light)" }}>
          {showInfraTab
            ? "Registered infrastructure isn't categorized yet — search by name or region instead."
            : showWorkloadTab
              ? "Pick the one workload the TEE should run on the selected dataset(s)."
              : isFLTechnique
                ? "Datasets whose providers have infrastructure set up for federated learning. Pick the ones to train on."
                : "Registered datasets aren't categorized yet — search by name instead."}
        </div>
        {/* Run TEE progress: polls the coordinator's GetJob every 5s. */}
        {teeJob?.job?.jobId && <TeeJobProgress token={token} jobId={teeJob.job.jobId} />}
      </aside>

      {/* Main content */}
      <div className="cat-main">
        {/* Toolbar */}
        <div className="cat-toolbar">
          {isSMPCTechnique && (
            <div className="cat-tabs">
              <button
                type="button"
                className={`cat-tab${activeTab === "dataset" ? " cat-tab--active" : ""}`}
                onClick={() => setActiveTab("dataset")}
              >
                <Database size={14} />
                Datasets
              </button>
              <button
                type="button"
                className={`cat-tab${activeTab === "infra" ? " cat-tab--active" : ""}`}
                onClick={() => setActiveTab("infra")}
              >
                <HardDrive size={14} />
                Infrastructure
              </button>
            </div>
          )}
          {isTEETechnique && (
            <div className="cat-tabs">
              <button
                type="button"
                className={`cat-tab${activeTab === "dataset" ? " cat-tab--active" : ""}`}
                onClick={() => setActiveTab("dataset")}
              >
                <Database size={14} />
                Datasets
              </button>
              <button
                type="button"
                className={`cat-tab${activeTab === "workload" ? " cat-tab--active" : ""}`}
                onClick={() => setActiveTab("workload")}
              >
                <Cpu size={14} />
                Workload
              </button>
              <button
                type="button"
                className={`cat-tab${activeTab === "infra" ? " cat-tab--active" : ""}`}
                onClick={() => setActiveTab("infra")}
              >
                <HardDrive size={14} />
                Infrastructure
              </button>
            </div>
          )}
          {!showWorkloadTab && (
          <div className="cat-search">
            <Search size={14} className="cat-search__icon" />
            {showInfraTab ? (
              <input
                className="cat-search__input"
                placeholder="Search infrastructure..."
                value={infraSearchQuery}
                onChange={e => setInfraSearchQuery(e.target.value)}
              />
            ) : (
              <input
                className="cat-search__input"
                placeholder="Search datasets..."
                value={datasetSearchQuery}
                onChange={e => setDatasetSearchQuery(e.target.value)}
              />
            )}
          </div>
          )}
          <button
            className="btn btn-secondary cat-back-btn"
            onClick={() => navigate(returnTo)}
          >
            ← Back
          </button>
        </div>

        {/* Content area */}
        <div className="cat-content">
          {showWorkloadTab ? (
            /* Workload tab — TEE only, single selection (clicking the selected one clears it). */
            <div className="cat-list">
              {workloadsError && (
                <div className="error-message" style={{ fontSize: 13, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span>{workloadsError}</span>
                  <button type="button" className="btn btn-secondary" style={{ width: "auto" }} onClick={loadWorkloads}>
                    Retry
                  </button>
                </div>
              )}
              <div className="cat-simple-list">
                {workloads.map(w => (
                  <button
                    key={w.id}
                    type="button"
                    className={`cat-simple-item${selectedWorkloadId === w.id ? " cat-simple-item--selected" : ""}`}
                    onClick={() => setSelectedWorkloadId(prev => (prev === w.id ? null : w.id))}
                  >
                    <Cpu size={16} />
                    <span className="cat-simple-item__name">{w.name}</span>
                    {selectedWorkloadId === w.id && <CheckCircle2 size={15} />}
                  </button>
                ))}
              </div>
            </div>
          ) : showInfraTab ? (
            /* Infrastructure Catalogue (InfraCat) tab — SMPC only. */
            <div className="cat-list">
              {infraLoading ? (
                <div className="cat-empty">
                  <HardDrive size={40} />
                  <p>Loading infrastructure…</p>
                </div>
              ) : infraError ? (
                <div className="cat-empty">
                  <AlertCircle size={40} />
                  <p>Could not load infrastructure</p>
                  <span>{infraError}</span>
                </div>
              ) : filteredInfraList.length > 0 ? (
                <div className="cat-simple-list">
                  {filteredInfraList.map(infra => {
                    const isSelected = selectedInfraIds.includes(infra.item_id);
                    // Once 2 are selected, every other row's select button
                    // disables — makes the exactly-2 cap discoverable rather
                    // than a silent no-op on a 3rd click.
                    const capReached = selectedInfraIds.length >= infraCap && !isSelected;
                    const isExpanded = expandedInfraIds.has(infra.item_id);
                    const detail = infraDetailsCache[infra.item_id];
                    return (
                      <div key={infra.item_id} className={`cat-infra-item${isSelected ? " cat-infra-item--selected" : ""}`}>
                        <div className="cat-infra-item__row">
                          <button
                            type="button"
                            className="cat-infra-item__select"
                            onClick={() => handleInfraSelect(infra.item_id)}
                            disabled={capReached}
                            title={capReached ? "2 infrastructure providers already selected — deselect one first" : undefined}
                          >
                            <HardDrive size={16} />
                            <span className="cat-simple-item__name">
                              {infra.name || infra.item_id}
                              {infra.region ? ` — ${infra.region}` : ""}
                            </span>
                            {isSelected && <CheckCircle2 size={15} />}
                          </button>
                          <button
                            type="button"
                            className={`cat-infra-item__expand${isExpanded ? " cat-infra-item__expand--open" : ""}`}
                            onClick={() => toggleInfraDetails(infra.item_id)}
                            title={isExpanded ? "Hide details" : "Show details"}
                          >
                            <ChevronDown size={16} />
                          </button>
                        </div>
                        {isExpanded && (
                          <div className="cat-infra-item__details">
                            {!detail || detail.loading ? (
                              <div className="cat-status" style={{ justifyContent: "flex-start" }}>
                                <Loader2 size={14} className="spin" />
                                <span>Loading infrastructure details…</span>
                              </div>
                            ) : detail.error ? (
                              <div className="error-message" style={{ fontSize: 13 }}>{detail.error}</div>
                            ) : (
                              <InfraDetails infra={infra} details={detail.data} />
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="cat-empty">
                  <HardDrive size={40} />
                  <p>No infrastructure registered yet</p>
                  <span>Infrastructure shows up here once an infrastructure provider registers one</span>
                </div>
              )}
            </div>
          ) : (
            /* Dataset tab — default, and the only tab for FL (no tab bar shown at all). */
            <div className="cat-list">
              {datasetsLoading ? (
                <div className="cat-empty">
                  <Database size={40} />
                  <p>Loading datasets…</p>
                </div>
              ) : datasetsError ? (
                <div className="cat-empty">
                  <AlertCircle size={40} />
                  <p>Could not load datasets</p>
                  <span>{datasetsError}</span>
                </div>
              ) : filteredDatasetList.length > 0 ? (
                <div className="cat-simple-list">
                  {filteredDatasetList.map(d => (
                    <button
                      key={d.id}
                      type="button"
                      className={`cat-simple-item${selectedDatasetIds.includes(d.id) ? " cat-simple-item--selected" : ""}`}
                      onClick={() => handleDatasetSelect(d.id)}
                    >
                      <Database size={16} />
                      <span className="cat-simple-item__name">{d.name}</span>
                      {d.provider && (
                        <span style={{ fontSize: 12, color: "var(--text-light)", whiteSpace: "nowrap" }}>
                          by {d.provider}
                        </span>
                      )}
                      {selectedDatasetIds.includes(d.id) && <CheckCircle2 size={15} />}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="cat-empty">
                  <Database size={40} />
                  <p>No datasets registered yet</p>
                  <span>Datasets show up here once a data provider registers one</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right panel — selection summary */}
      <aside className="cat-summary">
        <div className="cat-summary__header">
          <Server size={16} />
          <span>Workload Configuration</span>
        </div>

        {error && (
          <div className="error-message" style={{ marginBottom: 12, fontSize: 13 }}>
            {error}
          </div>
        )}

        {/* Technique slot */}
        <div className={`cat-slot${technique ? " cat-slot--filled" : ""}`}>
          <div className="cat-slot__icon">
            <Server size={16} />
          </div>
          <div className="cat-slot__info">
            <div className="cat-slot__label">Service</div>
            {technique
              ? <div className="cat-slot__value">{technique}</div>
              : <div className="cat-slot__placeholder">Not set — start from Services &gt; SMPC or Anonymization</div>
            }
          </div>
        </div>

        {/* Dataset slot(s) — any number >= 1 */}
        <div className={`cat-slot${selectedDatasetIds.length ? " cat-slot--filled" : ""}`}>
          <div className="cat-slot__icon">
            <Database size={16} />
          </div>
          <div className="cat-slot__info">
            <div className="cat-slot__label">Dataset{selectedDatasetIds.length > 1 ? "s" : ""}</div>
            {selectedDatasets.length ? (
              selectedDatasets.map(d => (
                <div key={d.id} className="cat-slot__value" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span>{d.name || d.id}</span>
                  <button className="cat-icon-btn cat-slot__clear" onClick={() => handleDatasetSelect(d.id)} title="Clear">
                    <X size={13} />
                  </button>
                </div>
              ))
            ) : (
              <div className="cat-slot__placeholder">No dataset selected</div>
            )}
          </div>
        </div>

        {/* Workload slot — TEE only, exactly 1 required */}
        {isTEETechnique && (
          <div className={`cat-slot${selectedWorkload ? " cat-slot--filled" : ""}`}>
            <div className="cat-slot__icon">
              <Cpu size={16} />
            </div>
            <div className="cat-slot__info">
              <div className="cat-slot__label">Workload</div>
              {selectedWorkload ? (
                <div className="cat-slot__value" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span>{selectedWorkload.name}</span>
                  <button className="cat-icon-btn cat-slot__clear" onClick={() => setSelectedWorkloadId(null)} title="Clear">
                    <X size={13} />
                  </button>
                </div>
              ) : (
                <div className="cat-slot__placeholder">No workload selected</div>
              )}
            </div>
          </div>
        )}

        {/* Infrastructure slot(s) — SMPC exactly 2, TEE optional 1 */}
        {(isSMPCTechnique || isTEETechnique) && (
          <div className={`cat-slot${selectedInfraIds.length ? " cat-slot--filled" : ""}`}>
            <div className="cat-slot__icon">
              <HardDrive size={16} />
            </div>
            <div className="cat-slot__info">
              <div className="cat-slot__label">Infrastructure ({selectedInfraIds.length}/{infraCap}{isTEETechnique ? ", optional" : ""})</div>
              {selectedInfras.length ? (
                selectedInfras.map(infra => (
                  <div key={infra.item_id} className="cat-slot__value" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span>{infra.name || infra.item_id}</span>
                    <button className="cat-icon-btn cat-slot__clear" onClick={() => handleInfraSelect(infra.item_id)} title="Clear">
                      <X size={13} />
                    </button>
                  </div>
                ))
              ) : (
                <div className="cat-slot__placeholder">No infrastructure selected</div>
              )}
            </div>
          </div>
        )}

        {/* TEE: purpose of processing — shown to data providers in the DPDP
            Rule 3 consent notice and covered by the signed contract hash. */}
        {/* Hidden for now — purpose is optional.
        {isTEETechnique && (
          <div style={{ marginBottom: 12 }}>
            <label className="label" htmlFor="tee-purpose">Purpose of processing</label>
            <textarea
              id="tee-purpose"
              className="input"
              rows={3}
              maxLength={1000}
              value={purpose}
              onChange={e => setPurpose(e.target.value)}
              placeholder="e.g. Anonymise hospital admission records to study seasonal bed occupancy"
              style={{ width: "100%", resize: "vertical" }}
            />
            <div style={{ fontSize: 12, color: "var(--text-light)", marginTop: 4 }}>
              Shown to each data provider in their consent notice. Their consent covers this purpose only.
            </div>
          </div>
        )}
        */}

        {/* Status */}
        <div className={`cat-status${canRun ? " cat-status--ready" : ""}`}>
          {canRun
            ? <><CheckCircle2 size={15} /><span>{isFLTechnique ? "Ready to continue to FL configuration" : "Ready to generate consent request"}</span></>
            : <><AlertCircle size={15} /><span>Select {missingItems.join(", ")} to continue</span></>
          }
        </div>

        {/* FL: no contract from here — carry the picked datasets to the FL
            configuration page, which invites their providers. */}
        {isFLTechnique ? (
          <button
            className="btn btn-primary"
            style={{ width: "100%", marginTop: 0 }}
            disabled={!canRun}
            onClick={() => navigate("/app/services/fl/federated-learning", {
              state: { flDatasets: selectedDatasets.map(d => d.fl) },
            })}
          >
            <Play size={14} style={{ marginRight: 6 }} />Continue to FL Configuration
          </button>
        ) : (
        /* Generate button — this only builds and displays a contract. For
            TEE/SMPC it can then be submitted for a run via the button below. */
        <button
          className="btn btn-primary"
          style={{ width: "100%", marginTop: 0 }}
          disabled={!canRun || isGenerating}
          onClick={handleGenerateContract}
        >
          {isGenerating ? (
            "Generating Consent Request..."
          ) : (
            <><Play size={14} style={{ marginRight: 6 }} />Generate Consent Request</>
          )}
        </button>
        )}

        {generatedContract && (
          <div className="card" style={{ marginTop: 14 }}>
            <div className="cat-summary__header" style={{ padding: 0, marginBottom: 10 }}>
              <CheckCircle2 size={16} />
              <span>Generated Consent Request (preview only — not submitted)</span>
            </div>
            <div className="grid">
              <div>
                <div className="label">Technique</div>
                <div className="value">{generatedContract.technique}</div>
              </div>
              <div>
                <div className="label">Contract ID</div>
                <div className="value" style={{ fontSize: 12, wordBreak: "break-all" }}>{generatedContract.contract_id}</div>
              </div>
            </div>
            {consentExpiryNotice && (
              <div className="info-banner" style={{ marginTop: 12, marginBottom: 0, fontSize: 13 }}>
                {consentExpiryNotice}
              </div>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              style={{ width: "100%", marginTop: 12 }}
              onClick={() => setShowContractPreview(true)}
            >
              <FileText size={14} style={{ marginRight: 6 }} />Preview Consent Request
            </button>

            {(technique === "TEE" || technique === "SMPC") && (
              <div style={{ marginTop: 14, borderTop: "1px solid var(--border-color)", paddingTop: 14 }}>
                {(!teeSession || teeSession.status === "failed") && (
                  <>
                    {needsSignatures && (
                      <div style={{ marginBottom: 10, fontSize: 13 }}>
                        <div className="label" style={{ marginBottom: 4 }}>Data-provider signatures</div>
                        {signatureError ? (
                          <div className="error-message" style={{ fontSize: 13 }}>{signatureError}</div>
                        ) : !signatureStatus ? (
                          <div style={{ color: "var(--text-light)" }}>Checking signatures…</div>
                        ) : (
                          <>
                            <div style={{ color: allSigned ? "var(--success, #2e7d32)" : "var(--text-light)" }}>
                              {allSigned ? "Signatures matching ✓ — can run" : "Signatures not matching yet"}
                            </div>
                            {/* {contractEdited && (
                              <div className="error-message" style={{ marginTop: 6, fontSize: 13 }}>
                                Edited after signing — this consent request no longer matches what the data providers signed, so the run will be refused.
                              </div>
                            )} */}
                            {contractEdited && (
                              <div style={{ marginTop: 6, fontSize: 13, color: "var(--text-light)" }}>
                                Edited — the change is accepted without the data providers signing again; the run uses the new details.
                              </div>
                            )}
                            {!allSigned && !contractEdited && (
                              <div style={{ marginTop: 6, color: "var(--text-light)" }}>
                                This can't run until every data provider has signed this consent request.
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )}
                    {!datasetUrl && (
                      <div className="error-message" style={{ marginBottom: 10, fontSize: 13 }}>
                        This dataset's policy has no data URL set — go to Upload Dataset and add one before running.
                      </div>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ width: "100%" }}
                      disabled={isStartingRun || !datasetUrl || (!allSigned && !contractEdited)}
                      onClick={handleRunTee}
                    >
                      {isStartingRun ? (
                        <><Loader2 size={14} className="spin" style={{ marginRight: 6 }} />Submitting job...</>
                      ) : (
                        <><Play size={14} style={{ marginRight: 6 }} />Run TEE</>
                      )}
                    </button>
                    <div style={{ marginTop: 8, fontSize: 12, color: "var(--text-light)" }}>
                      Submits this contract's workload to the Kata coordinator (grpcurl CreateJob).
                      {/* This starts a real confidential VM — it bills while running. */}
                    </div>
                    {teeJob?.error && (
                      <div className="error-message" style={{ marginTop: 10, fontSize: 13 }}>
                        {teeJob.error}
                      </div>
                    )}
                    {teeJob?.job && (
                      <div style={{ marginTop: 10, fontSize: 13 }}>
                        <div style={{ color: "var(--success, #2e7d32)", marginBottom: 4 }}>Job submitted ✓</div>
                        <div>Job ID: <code>{teeJob.job.jobId || "—"}</code></div>
                        {/* <div>State: {teeJob.job.state || "—"}</div> */}
                        {teeJob.job.reason && <div>Reason: {teeJob.job.reason}</div>}
                      </div>
                    )}
                    {teeSession?.status === "failed" && (
                      <div className="error-message" style={{ marginTop: 10, fontSize: 13 }}>
                        {teeSession.error || "TEE session failed"}
                      </div>
                    )}
                  </>
                )}

                {teeSession && TEE_SESSION_ACTIVE.has(teeSession.status) && (
                  <>
                    <div className="cat-status" style={{ justifyContent: "flex-start" }}>
                      <Loader2 size={15} className="spin" />
                      <span>{TEE_SESSION_LABELS[teeSession.status] || "Working…"}</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ width: "100%", marginTop: 8 }}
                      disabled={isTerminating}
                      onClick={handleTerminate}
                    >
                      {isTerminating ? (
                        <><Loader2 size={13} className="spin" style={{ marginRight: 6 }} />Stopping...</>
                      ) : (
                        <><Square size={12} style={{ marginRight: 6 }} />Stop / terminate VM</>
                      )}
                    </button>
                  </>
                )}

                {teeSession?.status === "complete" && (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ width: "100%" }}
                      disabled={isDownloading}
                      onClick={handleDownloadResult}
                    >
                      {isDownloading ? (
                        <><Loader2 size={14} className="spin" style={{ marginRight: 6 }} />Downloading...</>
                      ) : (
                        <><Download size={14} style={{ marginRight: 6 }} />Download Anonymized Data</>
                      )}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ width: "100%", marginTop: 8 }}
                      disabled={isTerminating}
                      onClick={handleTerminate}
                    >
                      {isTerminating ? (
                        <><Loader2 size={13} className="spin" style={{ marginRight: 6 }} />Stopping...</>
                      ) : (
                        <><Square size={12} style={{ marginRight: 6 }} />Stop / terminate VM</>
                      )}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ width: "100%", marginTop: 8 }}
                      onClick={() => { setTeeSession(null); setDownloadError(null); }}
                    >
                      <RefreshCw size={13} style={{ marginRight: 6 }} />Run again
                    </button>
                    {downloadError && (
                      <div className="error-message" style={{ marginTop: 10, fontSize: 13 }}>
                        {downloadError}
                      </div>
                    )}
                  </>
                )}

                {teeSession?.status === "terminated" && (
                  <>
                    <div className="cat-status">
                      <CheckCircle2 size={15} />
                      <span>VM terminated</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ width: "100%", marginTop: 8 }}
                      onClick={() => { setTeeSession(null); setDownloadError(null); }}
                    >
                      <RefreshCw size={13} style={{ marginRight: 6 }} />Run again
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </aside>

      <ContractPreviewModal
        open={showContractPreview}
        contract={generatedContract}
        onClose={() => setShowContractPreview(false)}
        onEdit={technique === "TEE" ? handleSaveContractEdit : undefined}
        workloads={workloads}
      />
    </div>
  );
}

// c's consent end (validity.valid_until, which a data provider can bring
// earlier), as a comparable string.
function consentExpiryKey(c) {
  return c?.validity?.valid_until || "";
}
