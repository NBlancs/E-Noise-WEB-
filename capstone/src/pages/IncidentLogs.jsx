import { useMemo, useState } from "react";
import { Topbar } from "../components/layout/Topbar";
import { MetricCard } from "../components/dashboard/MetricCard";
import { IncidentTable } from "../components/incidents/IncidentTable";
import { IncidentModal } from "../components/incidents/IncidentModal";
import { ConfirmViolationModal } from "../components/incidents/ConfirmViolationModal";
import { ConfirmDialog } from "../components/common/Modal";
import { Input, Select } from "../components/common/FormFields";
import { Pager } from "../components/common/Pager";
import { AsyncSection } from "../components/common/UiStates";
import { useIncidents } from "../hooks/useIncidents";
import { useRealtime } from "../hooks/useRealtime";
import { useTables } from "../hooks/useTables";
import { incidentsApi } from "../services/incidents";
import { exportsApi } from "../services/exports";
import { rangeParams } from "../utils/dates";
import { affectsIncidentLog, matchesIncidentQuery, paginateItems } from "../utils/incidentsFilter";
import { useToast } from "../context/ToastContext";
import { FILTERED_STATUSES } from "../constants";

const RANGES = [
  { value: "all", label: "All time" },
  { value: "today", label: "Today" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" }
];

const PAGE_SIZES = [
  { value: "10", label: "10 per page" },
  { value: "25", label: "25 per page" },
  { value: "50", label: "50 per page" }
];

const INITIAL_PAGES = { violations: 0, filtered: 0, dismissed: 0 };

// Violations = CONFIRMED (strikes). Filtered = loud events the server did
// not confirm (IGNORED: not a violation sound / paused table; UNVERIFIED:
// no usable label), kept for review. Dismissed = reviewed, not a violation.
const TABS = [
  { key: "violations", label: "Violations", statuses: ["CONFIRMED"] },
  { key: "filtered", label: "Filtered", statuses: FILTERED_STATUSES },
  { key: "dismissed", label: "Dismissed", statuses: ["DISMISSED"] }
];

const startOfToday = () => rangeParams("today").from;

export default function IncidentLogs() {
  const [range, setRange] = useState("all");
  const [tableId, setTableId] = useState("");
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState("violations");
  const [pageSize, setPageSize] = useState(10);
  const [pageByTab, setPageByTab] = useState(INITIAL_PAGES);
  const params = useMemo(() => ({ ...rangeParams(range), table_id: tableId }), [range, tableId]);

  const resetPages = () => setPageByTab(INITIAL_PAGES);
  const handleRangeChange = next => { setRange(next); resetPages(); };
  const handleTableChange = next => { setTableId(next); resetPages(); };
  const handleSearchChange = next => { setSearch(next); resetPages(); };
  const handlePageSizeChange = next => { setPageSize(Number(next)); resetPages(); };

  const incidentsQuery = useIncidents(params);
  // Refetch with the active server filters, including on reconnect. Ordinary
  // sensor readings don't change the log and must not trigger requests.
  const refreshLog = () => incidentsQuery.reload({ background: true });
  useRealtime({
    fetcher: refreshLog,
    onEvent: event => {
      if (affectsIncidentLog(event, tableId)) refreshLog();
    }
  });
  const tablesQuery = useTables();
  const { showToast } = useToast();
  const [modal, setModal] = useState({ open: false, incident: null });
  const [confirmViolation, setConfirmViolation] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const incidents = useMemo(() => incidentsQuery.data?.incidents ?? [], [incidentsQuery.data]);
  const tables = tablesQuery.data?.tables ?? [];
  const confirmed = incidents.filter(i => i.status === "CONFIRMED");
  // Exact category match (no substring matching).
  const count = category => confirmed.filter(i => i.category === category).length;
  const today = startOfToday();
  const filteredToday = incidents.filter(i => FILTERED_STATUSES.includes(i.status) && i.occurred_at >= today).length;
  const trimmedSearch = search.trim();
  const searched = useMemo(() => incidents.filter(i => matchesIncidentQuery(i, trimmedSearch)), [incidents, trimmedSearch]);
  const inTab = (incident, t) => t.statuses.includes(incident.status) || (t.key === "violations" && incident.status === "MONITORING");
  const tabCounts = Object.fromEntries(TABS.map(t => [t.key, searched.filter(i => inTab(i, t)).length]));
  // MONITORING rows (manual/legacy) are shown with the violations tab.
  const activeTab = TABS.find(t => t.key === tab);
  const shown = searched.filter(i => inTab(i, activeTab));
  const paged = paginateItems(shown, pageByTab[tab] ?? 0, pageSize);

  const save = async payload => {
    if (modal.incident) await incidentsApi.update(modal.incident.id, payload);
    else await incidentsApi.create(payload);
    showToast("Incident saved");
    setModal({ open: false, incident: null });
    incidentsQuery.reload();
  };

  // "Confirm as violation": the admin picked a violation category.
  const confirmAsViolation = async (incident, category) => {
    await incidentsApi.update(incident.id, { status: "CONFIRMED", category });
    showToast("Confirmed as a violation");
    setConfirmViolation(null);
    incidentsQuery.reload();
  };

  // "Keep ignored": reviewed and agreed with the filter. The row moves to
  // Dismissed so the Filtered tab only holds events still to review.
  const keepIgnored = async incident => {
    setBusyId(incident.id);
    try {
      await incidentsApi.update(incident.id, { status: "DISMISSED", notes: incident.notes ? `${incident.notes}\nReviewed: kept ignored.` : "Reviewed: kept ignored." });
      showToast("Kept as not a violation");
      incidentsQuery.reload();
    } catch (err) {
      showToast(err.message || "Could not update incident", "error");
    } finally {
      setBusyId(null);
    }
  };

  const remove = async () => {
    setDeleting(true);
    try {
      await incidentsApi.remove(confirmDelete.id);
      showToast("Incident deleted");
      incidentsQuery.reload();
    } catch (err) {
      showToast(err.message || "Could not delete incident", "error");
    } finally {
      setDeleting(false);
      setConfirmDelete(null);
    }
  };

  const exportCsv = () => exportsApi.incidents(params).catch(err => showToast(err.message || "Export failed", "error"));

  const emptyProps = trimmedSearch
    ? { icon: "ti-search", title: "No matching incidents", subtitle: `No ${activeTab.label.toLowerCase()} match "${trimmedSearch}".` }
    : {
      violations: { icon: "ti-mood-smile", title: "No violations yet" },
      filtered: { icon: "ti-filter", title: "Nothing to review", subtitle: "Loud sounds that weren't violations show here." },
      dismissed: { icon: "ti-check", title: "No dismissed incidents" }
    }[tab];

  return (
    <div className="page">
      <Topbar title="Incident Logs" subtitle="Violations, filtered and dismissed incidents">
        <button type="button" className="btn" onClick={exportCsv}><i className="ti ti-download" /> Export CSV</button>
        <button type="button" className="btn btn-primary" onClick={() => setModal({ open: true, incident: null })} disabled={!tables.length}>
          <i className="ti ti-plus" /> Log incident
        </button>
      </Topbar>

      <div className="metrics-grid metrics-grid-5">
        <MetricCard label="Violations shown" value={confirmed.length} icon="ti-list" iconClass="ico-a" note="Confirmed only" />
        <MetricCard label="Loud conversation" value={count("Loud Conversation")} icon="ti-message-circle" iconClass="ico-r" />
        <MetricCard label="Mobile phone" value={count("Mobile Phone Noise")} icon="ti-device-mobile" iconClass="ico-a" />
        <MetricCard label="Music" value={count("Music")} icon="ti-music" iconClass="ico-b" />
        <MetricCard label="Filtered today" value={filteredToday} icon="ti-filter" iconClass="ico-g" note="Loud, but not a violation" />
      </div>

      <div className="card card-flush">
        <div className="card-section">
          <div className="tabs" role="tablist" aria-label="Incident types">
            {TABS.map(t => (
              <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={`tab ${tab === t.key ? "active" : ""}`} onClick={() => setTab(t.key)}>
                {t.label} <span className="tab-count">{tabCounts[t.key]}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="card-section">
          <div className="filter-bar">
            <div className="filter-search">
              <Input
                label="Search"
                type="search"
                value={search}
                onChange={handleSearchChange}
                placeholder="ID, table, occupant, sound, status..."
              />
            </div>
            <Select label="Period" value={range} onChange={handleRangeChange} options={RANGES} />
            <Select label="Table" value={tableId} onChange={handleTableChange} options={[{ value: "", label: "All tables" }, ...tables.map(t => ({ value: String(t.id), label: `Table ${t.table_number}` }))]} />
            <Select label="Show" value={String(pageSize)} onChange={handlePageSizeChange} options={PAGE_SIZES} />
          </div>
        </div>
        <AsyncSection
          loading={incidentsQuery.loading}
          error={incidentsQuery.error}
          data={paged.items}
          isEmpty={d => !d.length}
          onRetry={incidentsQuery.reload}
          loadingLabel="Loading incidents..."
          emptyProps={emptyProps}
        >
          {data => (
            <>
              <IncidentTable
                incidents={data}
                mode={tab}
                busyId={busyId}
                onEdit={incident => setModal({ open: true, incident })}
                onDelete={setConfirmDelete}
                onConfirm={setConfirmViolation}
                onKeepIgnored={keepIgnored}
              />
              <div className="card-footer">
                <Pager
                  total={paged.total}
                  offset={paged.offset}
                  count={paged.items.length}
                  pageSize={pageSize}
                  onPage={nextPage => setPageByTab(prev => ({ ...prev, [tab]: nextPage }))}
                  label={tab === "violations" ? "violations" : "incidents"}
                />
              </div>
            </>
          )}
        </AsyncSection>
      </div>

      <IncidentModal open={modal.open} tables={tables} initial={modal.incident} onClose={() => setModal({ open: false, incident: null })} onSubmit={save} />
      <ConfirmViolationModal incident={confirmViolation} onClose={() => setConfirmViolation(null)} onConfirm={confirmAsViolation} />
      <ConfirmDialog
        open={!!confirmDelete}
        title="Delete incident"
        message={`Delete incident #${confirmDelete?.id}? Any linked violation is removed too. This can't be undone.`}
        busy={deleting}
        onCancel={() => setConfirmDelete(null)}
        onConfirm={remove}
      />
    </div>
  );
}
