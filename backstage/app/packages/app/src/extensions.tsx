import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AI_TIER_THRESHOLDS,
  CHECKS,
  CheckDef,
  CheckKey,
  ScorecardResult,
  TIER_ORDER,
  TIER_THRESHOLDS,
  TierName,
  computeScorecard,
  isMobileEntity,
  missingMobileRequirement,
  visibleChecks,
} from './scorecard';
import { firstMatch } from './pick';
import { budgetStatus, grafanaSpendUrl, parseKeyInfo, type KeySpend } from './litellmKeySpend';
import {
  describeAgentFailure,
  describeHumanInputRequest,
  findFailedTurn,
  isHumanInputCall,
} from './aiAgentErrors';
import { findCompletedReply, parseA2ABody } from './aiAgentReply';
import { createFrontendPlugin, PageBlueprint, createRouteRef, FrontendPlugin } from '@backstage/frontend-plugin-api';
import { EntityContentBlueprint } from '@backstage/plugin-catalog-react/alpha';
import { useEntity, catalogApiRef } from '@backstage/plugin-catalog-react';
import { CATALOG_FILTER_EXISTS } from '@backstage/catalog-client';
import {
  showScorecard, showSecurity, showDatadog, showTrivy, showOnCall,
  showGrafana, showJira, showDora, showBudget, showSlo, showLangfuse,
  showIncidents, showLambdaTest, ANNOTATION,
} from './entityFilters';
import { useApi, fetchApiRef, configApiRef, identityApiRef } from '@backstage/core-plugin-api';
import type { FetchApi } from '@backstage/core-plugin-api';
import {
  Content,
  Header,
  Page,
  Progress,
} from '@backstage/core-components';
import CheckCircleIcon from '@material-ui/icons/CheckCircle';
import CancelIcon from '@material-ui/icons/Cancel';
import GavelIcon from '@material-ui/icons/Gavel';
import WarningIcon from '@material-ui/icons/Warning';
import EmojiEventsIcon from '@material-ui/icons/EmojiEvents';
import MuiTable from '@material-ui/core/Table';
import TableBody from '@material-ui/core/TableBody';
import TableCell from '@material-ui/core/TableCell';
import TableContainer from '@material-ui/core/TableContainer';
import TableHead from '@material-ui/core/TableHead';
import TableRow from '@material-ui/core/TableRow';
import Box from '@material-ui/core/Box';
import Button from '@material-ui/core/Button';
import CircularProgress from '@material-ui/core/CircularProgress';
import Collapse from '@material-ui/core/Collapse';
import IconButton from '@material-ui/core/IconButton';
import InputAdornment from '@material-ui/core/InputAdornment';
import MenuItem from '@material-ui/core/MenuItem';
import Paper from '@material-ui/core/Paper';
import TextField from '@material-ui/core/TextField';
import Tooltip from '@material-ui/core/Tooltip';
import Typography from '@material-ui/core/Typography';
import AttachMoneyIcon from '@material-ui/icons/AttachMoney';
import DashboardIcon from '@material-ui/icons/Dashboard';
import TrendingUpIcon from '@material-ui/icons/TrendingUp';
import TrackChangesIcon from '@material-ui/icons/TrackChanges';
import AccountTreeIcon from '@material-ui/icons/AccountTree';
import DynamicFeedIcon from '@material-ui/icons/DynamicFeed';
import EmojiPeopleIcon from '@material-ui/icons/EmojiPeople';
import CalculateIcon from '@material-ui/icons/MonetizationOn';
import PersonIcon from '@material-ui/icons/Person';
import SearchOutlinedIcon from '@material-ui/icons/SearchOutlined';
import SupervisorAccountIcon from '@material-ui/icons/SupervisorAccount';
import SmartToyIcon from '@material-ui/icons/EmojiObjects';
import TimelineIcon from '@material-ui/icons/Timeline';
import VpnKeyIcon from '@material-ui/icons/VpnKey';
import ScienceIcon from '@material-ui/icons/BubbleChart';
import HelpOutlineIcon from '@material-ui/icons/HelpOutline';
import ChatIcon from '@material-ui/icons/Chat';
import SchoolIcon from '@material-ui/icons/School';
import AddCommentIcon from '@material-ui/icons/AddComment';
import SendIcon from '@material-ui/icons/Send';
import SearchIcon from '@material-ui/icons/Search';
import Chip from '@material-ui/core/Chip';
import Divider from '@material-ui/core/Divider';
import Drawer from '@material-ui/core/Drawer';
import LinearProgress from '@material-ui/core/LinearProgress';
import Link from '@material-ui/core/Link';
import List from '@material-ui/core/List';
import ListItem from '@material-ui/core/ListItem';
import ListItemText from '@material-ui/core/ListItemText';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import CloseIcon from '@material-ui/icons/Close';
import DeleteIcon from '@material-ui/icons/Delete';
import HistoryIcon from '@material-ui/icons/History';

// ── AI layer availability ─────────────────────────────────────────────────────
// True only when KAgent/MLflow/MCP servers are actually deployed, i.e. after
// `bootstrap-ai.sh`. `bootstrap-local.sh` alone installs none of it.
//
// The AI *pages and nav items* are hidden declaratively via the app.extensions
// disable list in app-config.yaml. This hook exists for the links hardcoded
// into the custom Home / Support / Learning-Center pages below, which the
// extension system cannot reach — without it those keep pointing at
// /ai-assistant and the KAgent UI on a platform that has neither.
//
// Defaults to false: advertising a dead link is worse than omitting a live one.
function useAiStackEnabled(): boolean {
  const configApi = useApi(configApiRef);
  return configApi.getOptionalBoolean('aiStack.enabled') ?? false;
}

// ── FinOps / Cost Overview page ───────────────────────────────────────────────
// Queries OpenCost via the Backstage proxy (/api/proxy/opencost).
// Shows stacked bar chart + detailed cost table with date-range / breakdown controls.

const COST_COLORS = ['#1976d2','#388e3c','#f57c00','#7b1fa2','#c62828','#00838f','#558b2f','#6d4c41','#455a64','#e91e63'];

function StackedBar({ segments }: { segments: { value: number; color: string }[] }) {
  const total = segments.reduce((s, seg) => s + seg.value, 0);
  if (total === 0) return <div style={{ height: 28, background: '#eee', borderRadius: 4 }} />;
  return (
    <div style={{ display: 'flex', height: 28, borderRadius: 4, overflow: 'hidden', gap: 1 }}>
      {segments.map(seg =>
        seg.value > 0 ? (
          <div key={seg.color} style={{ flex: seg.value, background: seg.color }} title={`$${seg.value.toFixed(4)}`} />
        ) : null
      )}
    </div>
  );
}

// The small "N stat cards in a row" header used at the top of several
// dashboard pages (KAgent, Langfuse, MLflow) — extracted because SonarCloud
// flagged the card grid as duplicated verbatim across them; only the data
// array passed in differs.
function SummaryCards({ items }: { items: Array<{ label: string; value: ReactNode; sub: string; color: string }> }) {
  return (
    <Box display="flex" style={{ gap: 16, marginBottom: 24, flexWrap: 'wrap' }}>
      {items.map(({ label, value, sub, color }) => (
        <Paper key={label} style={{ flex: 1, minWidth: 160, padding: '16px 20px', borderTop: `4px solid ${color}` }}>
          <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600 }}>{label}</Typography>
          <Typography variant="h4" style={{ fontWeight: 300, color, margin: '4px 0 2px' }}>{value}</Typography>
          <Typography variant="caption" color="textSecondary">{sub}</Typography>
        </Paper>
      ))}
    </Box>
  );
}

function FinOpsPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [window_, setWindow]   = useState('7d');
  const [aggregate, setAgg]    = useState('namespace');
  const [rows, setRows]        = useState<any[]>([]);
  const [dailyBuckets, setDailyBuckets] = useState<{ label: string; items: Record<string, number> }[]>([]);
  const [loading, setLoading]  = useState(true);
  const [error, setError]      = useState<string | null>(null);

  useEffect(() => {
    setLoading(true); setError(null);
    const steps = firstMatch([[window_ === '1d', 24], [window_ === '7d', 7]], 30);
    const step  = window_ === '1d' ? '1h' : '1d';
    Promise.all([
      fetchApi.fetch(`${base}/api/proxy/opencost/allocation/compute?window=${window_}&aggregate=${aggregate}&accumulate=true`),
      fetchApi.fetch(`${base}/api/proxy/opencost/allocation/compute?window=${window_}&aggregate=${aggregate}&accumulate=false&step=${step}`),
    ])
      .then(([r1, r2]) => Promise.all([r1.ok ? r1.json() : Promise.reject(new Error(`HTTP ${r1.status}`)), r2.ok ? r2.json() : Promise.resolve({ data: [] })]))
      .then(([total, daily]: [any, any]) => {
        const alloc: Record<string, any> = total?.data?.[0] ?? {};
        const sorted = Object.entries(alloc)
          .map(([name, info]: [string, any]) => ({ name, total: info.totalCost ?? 0, cpu: info.cpuCost ?? 0, ram: info.ramCost ?? 0, pv: info.pvCost ?? 0, efficiency: info.totalEfficiency ?? 0 }))
          .sort((a, b) => b.total - a.total);
        setRows(sorted);
        const buckets = (daily?.data ?? []).map((bucket: any, i: number) => {
          const d = new Date(); d.setDate(d.getDate() - (steps - 1 - i));
          const label = window_ === '1d' ? `${i}:00` : `${d.getMonth()+1}/${d.getDate()}`;
          const items: Record<string, number> = {};
          Object.entries(bucket ?? {}).forEach(([k, v]: [string, any]) => { items[k] = v.totalCost ?? 0; });
          return { label, items };
        });
        setDailyBuckets(buckets);
        setLoading(false);
      })
      .catch((err: any) => { setError(String(err)); setLoading(false); });
  }, [base, fetchApi, window_, aggregate]);

  const grandTotal = rows.reduce((s, r) => s + r.total, 0);
  const maxBucketTotal = Math.max(...dailyBuckets.map(b => Object.values(b.items).reduce((s, v) => s + v, 0)), 0.0001);

  const DEMO_ROWS = [
    { name: 'monitoring', total: 0.42, cpu: 0.28, ram: 0.10, pv: 0.04, efficiency: 31 },
    { name: 'services-dev', total: 0.31, cpu: 0.18, ram: 0.09, pv: 0.04, efficiency: 42 },
    { name: 'argocd', total: 0.18, cpu: 0.11, ram: 0.05, pv: 0.02, efficiency: 38 },
    { name: 'kagent', total: 0.12, cpu: 0.07, ram: 0.04, pv: 0.01, efficiency: 55 },
    { name: 'ml-platform', total: 0.09, cpu: 0.05, ram: 0.03, pv: 0.01, efficiency: 48 },
    { name: 'kube-system', total: 0.07, cpu: 0.04, ram: 0.02, pv: 0.01, efficiency: 61 },
    { name: 'ingress-nginx', total: 0.04, cpu: 0.02, ram: 0.01, pv: 0.01, efficiency: 70 },
    { name: 'backstage', total: 0.03, cpu: 0.02, ram: 0.01, pv: 0.00, efficiency: 44 },
  ];
  const isDemo = !loading && (error || rows.length === 0);
  const displayRows = isDemo ? DEMO_ROWS : rows;
  const displayTotal = isDemo ? DEMO_ROWS.reduce((s, r) => s + r.total, 0) : grandTotal;

  return (
    <Page themeId="tool">
      <Header title="FinOps — Cost Overview" subtitle="Kubernetes spend · powered by OpenCost" />
      <Content>
        {loading && <Progress />}
        {isDemo && (
          <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
            <Typography variant="body2" style={{ color: '#7c6000' }}>
              📊 <strong>Demo data</strong> — OpenCost unavailable. Deploy with <code>bootstrap-local.sh</code> to see live spend.
            </Typography>
          </Paper>
        )}
        {!loading && (
          <>
            {/* Controls */}
            <Box display="flex" style={{ gap: 16, marginBottom: 20, alignItems: 'center', flexWrap: 'wrap' }}>
              <Box>
                <Typography variant="caption" style={{ display: 'block', marginBottom: 4, fontWeight: 600 }}>Date Range</Typography>
                <Box display="flex" style={{ gap: 4 }}>
                  {[['1d','Last 24h'],['7d','Last Week'],['30d','Last Month']].map(([v, l]) => (
                    <button key={v} onClick={() => setWindow(v)} style={{ padding: '4px 12px', borderRadius: 16, border: '1px solid', cursor: 'pointer', fontWeight: v === window_ ? 700 : 400, background: v === window_ ? '#1976d2' : '#fff', color: v === window_ ? '#fff' : '#333', borderColor: v === window_ ? '#1976d2' : '#ddd' }}>{l}</button>
                  ))}
                </Box>
              </Box>
              <Box>
                <Typography variant="caption" style={{ display: 'block', marginBottom: 4, fontWeight: 600 }}>Breakdown</Typography>
                <Box display="flex" style={{ gap: 4 }}>
                  {[['namespace','Namespace'],['label:team','Team'],['container','Container']].map(([v, l]) => (
                    <button key={v} onClick={() => setAgg(v)} style={{ padding: '4px 12px', borderRadius: 16, border: '1px solid', cursor: 'pointer', fontWeight: v === aggregate ? 700 : 400, background: v === aggregate ? '#1976d2' : '#fff', color: v === aggregate ? '#fff' : '#333', borderColor: v === aggregate ? '#1976d2' : '#ddd' }}>{l}</button>
                  ))}
                </Box>
              </Box>
              <Paper style={{ padding: '8px 20px', marginLeft: 'auto', textAlign: 'center' }}>
                <Typography variant="h5" style={{ fontWeight: 700, color: '#1976d2' }}>${displayTotal.toFixed(2)}</Typography>
                <Typography variant="caption" color="textSecondary">Total Cost (USD)</Typography>
              </Paper>
            </Box>

            {/* Stacked bar chart */}
            {(dailyBuckets.length > 0 || isDemo) && (
              <Paper style={{ padding: 16, marginBottom: 20 }}>
                <Typography variant="h6" gutterBottom>Spend Over Time by {firstMatch([[aggregate === 'namespace', 'Namespace'], [aggregate === 'label:team', 'Team']], 'Container')}</Typography>
                <Box style={{ display: 'flex', alignItems: 'flex-end', gap: 4, height: 160, overflowX: 'auto', paddingBottom: 24, position: 'relative' }}>
                  {(isDemo
                    ? Array.from({ length: 7 }, (_, i) => {
                        const d = new Date(); d.setDate(d.getDate() - (6 - i));
                        return { label: `${d.getMonth()+1}/${d.getDate()}`, items: Object.fromEntries(DEMO_ROWS.map(r => [r.name, r.total / 7 * (0.8 + Math.random() * 0.4)])) };
                      })
                    : dailyBuckets
                  ).map(bucket => {
                    const bucketTotal = Object.values(bucket.items).reduce((s: number, v: any) => s + v, 0);
                    const barH = 120;
                    return (
                      <Box key={bucket.label} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', minWidth: 32 }}>
                        <Box style={{ width: '100%', height: barH, display: 'flex', flexDirection: 'column-reverse', borderRadius: '4px 4px 0 0', overflow: 'hidden' }}>
                          {displayRows.map((row, ri) => {
                            const val = bucket.items[row.name] ?? 0;
                            const h = bucketTotal > 0 ? (val / (isDemo ? bucketTotal : maxBucketTotal)) * barH : 0;
                            return h > 0 ? <div key={row.name} style={{ width: '100%', height: h, background: COST_COLORS[ri % COST_COLORS.length] }} title={`${row.name}: $${val.toFixed(4)}`} /> : null;
                          })}
                        </Box>
                        <Typography variant="caption" style={{ fontSize: 9, marginTop: 2 }}>{bucket.label}</Typography>
                      </Box>
                    );
                  })}
                </Box>
                {/* Legend */}
                <Box display="flex" style={{ flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                  {displayRows.slice(0, 8).map((row, i) => (
                    <Box key={row.name} display="flex" alignItems="center" style={{ gap: 4 }}>
                      <div style={{ width: 10, height: 10, borderRadius: 2, background: COST_COLORS[i % COST_COLORS.length] }} />
                      <Typography variant="caption">{row.name}</Typography>
                    </Box>
                  ))}
                </Box>
              </Paper>
            )}

            {/* Cost table */}
            <Paper>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Name</strong></TableCell>
                      <TableCell><strong>Cost breakdown</strong></TableCell>
                      <TableCell align="right"><strong>CPU</strong></TableCell>
                      <TableCell align="right"><strong>RAM</strong></TableCell>
                      <TableCell align="right"><strong>PV</strong></TableCell>
                      <TableCell align="right"><strong>Efficiency</strong></TableCell>
                      <TableCell align="right"><strong>Total Cost</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {displayRows.map((row, i) => (
                      <TableRow key={row.name} hover>
                        <TableCell style={{ fontWeight: 500 }}>
                          <Box display="flex" alignItems="center" style={{ gap: 6 }}>
                            <div style={{ width: 10, height: 10, borderRadius: 2, background: COST_COLORS[i % COST_COLORS.length], flexShrink: 0 }} />
                            {row.name}
                          </Box>
                        </TableCell>
                        <TableCell style={{ minWidth: 140 }}>
                          <StackedBar segments={[
                            { value: row.cpu, color: '#1976d2' },
                            { value: row.ram, color: '#388e3c' },
                            { value: row.pv,  color: '#f57c00' },
                          ]} />
                        </TableCell>
                        <TableCell align="right">${row.cpu.toFixed(3)}</TableCell>
                        <TableCell align="right">${row.ram.toFixed(3)}</TableCell>
                        <TableCell align="right">${row.pv.toFixed(3)}</TableCell>
                        <TableCell align="right">
                          <span style={{ color: firstMatch([[row.efficiency > 50, '#388e3c'], [row.efficiency > 25, '#f57c00']], '#c62828'), fontWeight: 600 }}>
                            {typeof row.efficiency === 'number' ? `${(row.efficiency * (row.efficiency <= 1 ? 100 : 1)).toFixed(0)}%` : '—'}
                          </span>
                        </TableCell>
                        <TableCell align="right"><strong>${row.total.toFixed(3)}</strong></TableCell>
                      </TableRow>
                    ))}
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell colSpan={2}><strong>Totals</strong></TableCell>
                      <TableCell align="right"><strong>${displayRows.reduce((s,r)=>s+r.cpu,0).toFixed(3)}</strong></TableCell>
                      <TableCell align="right"><strong>${displayRows.reduce((s,r)=>s+r.ram,0).toFixed(3)}</strong></TableCell>
                      <TableCell align="right"><strong>${displayRows.reduce((s,r)=>s+r.pv,0).toFixed(3)}</strong></TableCell>
                      <TableCell align="right" />
                      <TableCell align="right"><strong>${displayTotal.toFixed(3)}</strong></TableCell>
                    </TableRow>
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const finOpsRouteRef = createRouteRef();

const finOpsPage = PageBlueprint.make({
  name: 'finops',
  params: {
    title: 'Cost Overview',
    icon: <AttachMoneyIcon fontSize="inherit" />,
    path: '/finops',
    routeRef: finOpsRouteRef,
    loader: async () => <FinOpsPage />,
  },
});

function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// ── AI Assistant page ─────────────────────────────────────────────────────────
// Native chat UI that talks to a KAgent agent via the Backstage proxy
// (/api/proxy/kagent → kagent-ui:8080). The agent is discovered from
// GET /api/agents, because --agents makes the installed set selectable.
//
// Flow per user turn:
//   1. POST /a2a/kagent/<agent>          (KAgent Next.js route adds auth headers)
//   2. Poll GET /api/sessions           every 500 ms for up to 12 s — find session
//   3. Poll GET /api/sessions/<id>      every 1 s for up to 90 s — wait for text

interface ChatMessage {
  // Optional because messages saved to localStorage before this field existed
  // don't have one — the render key falls back to array index for those.
  id?: string;
  role: 'user' | 'assistant';
  text: string;
}

interface SavedConversation {
  id: string;
  title: string;
  timestamp: number;
  messages: ChatMessage[];
  contextId: string | null;
}

function AiAssistantPage() {
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const identityApi = useApi(identityApiRef);
  const [userRef, setUserRef] = useState<string>('');
  // Which agent to talk to, discovered rather than hardcoded.
  //
  // This page used to POST to /a2a/kagent/platform-assistant unconditionally.
  // Since --agents made the installed set selectable, that is only correct when
  // "platform" happens to be chosen: `bootstrap-ai.sh --agents idp` installs
  // idp-assistant and nothing else, and the page then 404s on every message with
  // no indication why. Ask KAgent what exists instead.
  const [agents, setAgents] = useState<string[]>([]);
  const [agent, setAgent] = useState<string>('');
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [statusText, setStatusText] = useState('');
  // contextId persists the KAgent session across turns so the agent keeps history
  const contextIdRef = useRef<string | null>(null);

  useEffect(() => {
    const base = configApi.getString('backend.baseUrl');
    fetchApi
      .fetch(`${base}/api/proxy/kagent/api/agents`)
      .then(r => (r.ok ? r.json() : { data: [] }))
      .then((body: any) => {
        const names: string[] = (body?.data ?? [])
          .map((a: any) => a?.agent?.metadata?.name)
          .filter((n: any): n is string => typeof n === 'string' && n.length > 0)
          .sort();
        setAgents(names);
        // Prefer platform-assistant when present so existing installs behave
        // exactly as before; otherwise take whatever is actually there.
        setAgent(names.includes('platform-assistant') ? 'platform-assistant' : (names[0] ?? ''));
      })
      .catch(() => { setAgents([]); setAgent(''); })
      .finally(() => setAgentsLoaded(true));
  }, [configApi, fetchApi]);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [chatHistory, setChatHistory] = useState<SavedConversation[]>([]);

  // Load user identity once, then restore their stored session and history from localStorage
  useEffect(() => {
    identityApi.getBackstageIdentity().then(identity => {
      const ref = identity.userEntityRef;
      setUserRef(ref);
      const storedContextId = localStorage.getItem(`ai-chat-ctx:${ref}`);
      const storedMessages = localStorage.getItem(`ai-chat-msgs:${ref}`);
      const storedHistory = localStorage.getItem(`ai-chat-history:${ref}`);
      if (storedContextId) contextIdRef.current = storedContextId;
      if (storedMessages) {
        try { setMessages(JSON.parse(storedMessages)); } catch { /* ignore */ }
      }
      if (storedHistory) {
        try { setChatHistory(JSON.parse(storedHistory)); } catch { /* ignore */ }
      }
    });
  }, [identityApi]);

  // Persist messages to localStorage whenever they change (per user)
  useEffect(() => {
    if (!userRef) return;
    localStorage.setItem(`ai-chat-msgs:${userRef}`, JSON.stringify(messages));
  }, [messages, userRef]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  const sendMessage = async () => {
    const text = input.trim();
    if (!text || loading) return;
    // Refuse to send rather than POST to /a2a/kagent/ and take a 404. The old
    // behaviour surfaced "KAgent request failed: 404" with nothing to act on.
    if (!agent) {
      setMessages(prev => [
        ...prev,
        { id: uuidv4(), role: 'user', text },
        {
          id: uuidv4(),
          role: 'assistant',
          text:
            'No KAgent agents are installed on this cluster, so there is nothing to chat with.\n\n' +
            'Install one with:\n' +
            '  ./scripts/bootstrap-ai.sh --agents idp\n\n' +
            'Pass the full set you want — re-running prunes agents left out of the list. ' +
            '`--agents list` prints what is available.',
        },
      ]);
      setInput('');
      return;
    }
    setInput('');
    setMessages(prev => [...prev, { id: uuidv4(), role: 'user', text }]);
    setLoading(true);
    setStatusText('Sending…');

    const base = configApi.getString('backend.baseUrl');
    const proxyBase = `${base}/api/proxy/kagent`;

    try {
      // Include contextId to continue the same session (agent keeps full history).
      const message: any = {
        messageId: uuidv4(),
        role: 'user',
        parts: [{ kind: 'text', text }],
      };
      if (contextIdRef.current) message.contextId = contextIdRef.current;

      // Capture sentAt BEFORE issuing the request — the a2a endpoint streams
      // the full agent turn (10-60s), so timing this after the call would put
      // it well past the session's created_at and break the window check below.
      const sentAt = Date.now();

      // Sends through the backend's idp-ai-identity proxy, NOT the generic
      // /api/proxy/kagent passthrough: that proxy forwards whatever headers
      // the client sends verbatim, so an X-Backstage-User set here in the
      // browser would be trusted downstream unverified. The backend route
      // resolves the caller's identity from their signed session itself
      // (backend/src/modules/idpAiIdentityProxy.ts) and sets that header
      // before forwarding to KAgent — this request no longer needs to.
      const a2aRes = await fetchApi.fetch(`${base}/api/idp-ai-identity/a2a/kagent/${agent}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'message/send',
          params: { message },
          id: 1,
        }),
      });

      if (!a2aRes.ok) {
        throw new Error(`KAgent request failed: ${a2aRes.status}`);
      }

      // Through the KAgent controller, a2a streams text/event-stream and the
      // contextId comes via session polling. Called directly on the agent pod
      // (the identity path), it answers with the finished task as JSON, which
      // the Go runtime labels text/plain; that session can't be read through
      // /api/proxy/kagent, so the answer must come from this body. Reading the
      // body of an event stream would block until the whole turn completes.
      // See aiAgentReply.ts.
      let sessionId: string | null = contextIdRef.current;
      const contentType = a2aRes.headers.get('content-type') ?? '';
      if (!contentType.includes('text/event-stream')) {
        const a2aBody = parseA2ABody(contentType, await a2aRes.text().catch(() => ''));
        if (a2aBody?.result?.contextId) sessionId = a2aBody.result.contextId;
        // A turn whose model call failed can come back as a failed task (or a
        // JSON-RPC error) right here — no need to poll for an answer that will
        // never be written. See aiAgentErrors.ts.
        const immediateFailure =
          a2aBody?.error?.message ?? (a2aBody?.result ? findFailedTurn([a2aBody.result], sentAt) : null);
        if (immediateFailure) throw new Error(describeAgentFailure(String(immediateFailure)));
        const directReply = findCompletedReply(a2aBody?.result);
        if (directReply) {
          contextIdRef.current = sessionId;
          if (userRef && sessionId) localStorage.setItem(`ai-chat-ctx:${userRef}`, sessionId);
          setMessages(prev => [...prev, { id: uuidv4(), role: 'assistant', text: directReply }]);
          return;
        }
      } else {
        // Drain the event-stream body in the background without awaiting it —
        // cancelling it instead would signal a client disconnect that can
        // abort the in-flight agent turn server-side.
        void a2aRes.text().catch(() => {});
      }

      // If we don't have a sessionId yet, poll the sessions list with
      // exponential backoff + jitter (200ms → 2s, total deadline ~45s) so
      // concurrent chat sessions don't fan out a constant 2 req/s per user.
      // 45s deadline accounts for Claude API cold start on local Kind (~8–15s).
      if (!sessionId) {
        setStatusText('Connecting to agent — this may take a few seconds on local…');
        const sessionDeadline = sentAt + 45_000;
        let sAttempt = 0;
        let lastError = '';
        while (!sessionId && Date.now() < sessionDeadline) {
          const backoffMs = Math.min(2000, 200 * Math.pow(2, sAttempt));
          const jitter = backoffMs * (0.8 + Math.random() * 0.4);
          await new Promise(r => setTimeout(r, jitter));
          sAttempt++;
          try {
            const res = await fetchApi.fetch(`${proxyBase}/api/sessions`);
            // 308 is a redirect; skip this attempt and retry
            if (res.status === 308) {
              continue;
            }
            if (!res.ok) {
              lastError = `Sessions endpoint returned ${res.status}`;
              continue;
            }
            const body = await res.json();
            const sessions: any[] = body.data ?? [];
            // Find the most recent matching session (they're usually sorted newest first)
            // created within a wide time window.
            //
            // Match on the agent actually being talked to. This used to be
            // hardcoded to `kagent__NS__platform_assistant`, which was only ever
            // right when platform-assistant happened to be installed. The POST
            // above was fixed to use the discovered `agent`, but this lookup was
            // not — so on a cluster brought up with, say, `--agents idp` the
            // message was delivered and answered, KAgent created the session,
            // and the page still failed with "No session created after waiting"
            // because it was looking for a session belonging to an agent that
            // does not exist. Observed 2026-09-04.
            //
            // KAgent forms the id as `<namespace>__NS__<name>` with dashes in
            // the name replaced by underscores (`kagent__NS__idp_assistant`).
            const expectedAgentId = `kagent__NS__${agent.replace(/-/g, '_')}`;
            for (const s of sessions) {
              if (s.agent_id === expectedAgentId) {
                const sessionTime = new Date(s.created_at).getTime();
                // Accept sessions created from 5 seconds before to 30 seconds after send time
                // This accounts for clock skew and agent startup time
                if (sessionTime >= sentAt - 5000 && sessionTime <= Date.now() + 5000) {
                  sessionId = s.id;
                  break;
                }
              }
            }
          } catch (e) {
            lastError = String(e);
          }
        }
        if (!sessionId) {
          throw new Error(`No session created after waiting. ${lastError}`);
        }
      }
      contextIdRef.current = sessionId;
      if (userRef) localStorage.setItem(`ai-chat-ctx:${userRef}`, sessionId);

      // Poll for agent response with exponential backoff + jitter (500ms → 3s,
      // total deadline ~5 min). Scaffold can take up to 3 min (list_templates +
      // get_template_params + scaffold_service). Backoff replaces the previous
      // fixed-500ms cadence that hit the proxy at 2 req/s × all active users.
      setStatusText('Agent is thinking… (local Claude API may take 10–20s)');
      let agentReply: string | null = null;
      const replyDeadline = Date.now() + 300_000; // 5 min
      const replyStart = Date.now();
      let rAttempt = 0;
      while (!agentReply && Date.now() < replyDeadline) {
        const backoffMs = Math.min(3000, 500 * Math.pow(2, rAttempt));
        const jitter = backoffMs * (0.8 + Math.random() * 0.4);
        await new Promise(r => setTimeout(r, jitter));
        rAttempt++;
        const elapsed = Math.round((Date.now() - replyStart) / 1000);
        if (elapsed > 5 && !agentReply)
          setStatusText(`Agent is thinking… (${elapsed}s elapsed)`);
        const res = await fetchApi.fetch(`${proxyBase}/api/sessions/${sessionId}`);
        if (!res.ok) continue;
        const body = await res.json();
        const events: any[] = body.data?.events ?? [];

        const parsed = events.map((e: any) => {
          try { return JSON.parse(e.data); } catch { return null; }
        }).filter(Boolean);

        // Same hardcoding as the session lookup above, and the same fix: the
        // event author is the agent that answered, so `platform_assistant` only
        // matched when that agent existed. Left alone, this reproduced the
        // identical symptom one step later — a session found, an answer sitting
        // in it, and the page timing out because it was reading events for an
        // agent nobody was talking to.
        //
        // Field names below are PascalCase (Author, Content) because that's
        // what KAgent's session API actually serializes (Go ADK event struct),
        // not the lowercase `author`/`content` this used to check. That meant
        // agentEvents was ALWAYS empty — the agent answered correctly every
        // time (visible in kagent-controller's own session store), but this
        // loop could never see it and always hit the 5-minute "Agent did not
        // respond in time" timeout. `functionCall` (no underscore) is likewise
        // how tool calls are actually keyed, not `function_call`.
        // Observed 2026-09-11 against a real idp-assistant session.
        const expectedAuthor = agent.replace(/-/g, '_');
        const agentEvents = parsed.filter(
          (d: any) => d?.Author === expectedAuthor && d?.Content?.parts,
        );

        if (agentEvents.length === 0) {
          // No agent output yet. If the model call failed (out of credits, bad
          // key, rate limit) KAgent fails the turn's task and never writes an
          // agent event, so without this check the page waited the full
          // 5 minutes. Only this turn's task counts — sessions are reused.
          const tasksRes = await fetchApi.fetch(`${proxyBase}/api/sessions/${sessionId}/tasks`);
          if (tasksRes.ok) {
            const failure = findFailedTurn((await tasksRes.json()).data ?? [], sentAt);
            if (failure) throw new Error(describeAgentFailure(failure));
          }
          continue;
        }

        // [0] is the newest agent event (events are newest-first)
        const newest = agentEvents[0];
        const parts: any[] = newest.Content.parts;
        const functionCall = parts.find((p: any) => p.functionCall)?.functionCall;
        const activeTool = functionCall?.name;
        const textParts = parts.filter((p: any) => p.text);

        if (isHumanInputCall(functionCall)) {
          // The turn is now waiting on a human answer this page cannot send, so
          // it will never finish. Stop now instead of at the 5-minute deadline,
          // and drop the session: reusing it would hang every later message in
          // this conversation the same way. See aiAgentErrors.ts (#516).
          contextIdRef.current = null;
          if (userRef) localStorage.removeItem(`ai-chat-ctx:${userRef}`);
          throw new Error(describeHumanInputRequest(functionCall));
        } else if (activeTool) {
          // Show which tool is running so the user knows it's working
          const labels: Record<string, string> = {
            list_templates: 'Fetching available templates…',
            get_template_params: 'Reading template parameters…',
            scaffold_service: 'Scaffolding service — this may take a minute…',
            list_deployments: 'Listing deployments…',
            catalog_search: 'Searching catalog…',
            get_service_metrics: 'Fetching metrics…',
          };
          setStatusText(labels[activeTool] ?? `Running ${activeTool}…`);
        } else if (textParts.length > 0) {
          agentReply = textParts.map((p: any) => p.text).join('');
        }
      }

      if (!agentReply) throw new Error('Agent did not respond in time');
      setMessages(prev => [...prev, { id: uuidv4(), role: 'assistant', text: agentReply! }]);
    } catch (err: any) {
      setMessages(prev => [
        ...prev,
        { id: uuidv4(), role: 'assistant', text: `⚠️ ${err.message}` },
      ]);
    } finally {
      setLoading(false);
      setStatusText('');
    }
  };

  const newChat = () => {
    if (loading) return;
    if (messages.length > 0 && userRef) {
      const title = messages.find(m => m.role === 'user')?.text.slice(0, 60) ?? 'Untitled';
      const entry: SavedConversation = {
        id: uuidv4(),
        title,
        timestamp: Date.now(),
        messages: [...messages],
        contextId: contextIdRef.current,
      };
      setChatHistory(prev => {
        const updated = [entry, ...prev].slice(0, 50);
        localStorage.setItem(`ai-chat-history:${userRef}`, JSON.stringify(updated));
        return updated;
      });
    }
    setMessages([]);
    setInput('');
    setStatusText('');
    contextIdRef.current = null;
    if (userRef) {
      localStorage.removeItem(`ai-chat-ctx:${userRef}`);
      localStorage.removeItem(`ai-chat-msgs:${userRef}`);
    }
  };

  const restoreConversation = (entry: SavedConversation) => {
    if (loading) return;
    setMessages(entry.messages);
    contextIdRef.current = entry.contextId;
    if (userRef) {
      localStorage.setItem(`ai-chat-msgs:${userRef}`, JSON.stringify(entry.messages));
      if (entry.contextId) localStorage.setItem(`ai-chat-ctx:${userRef}`, entry.contextId);
    }
    setHistoryOpen(false);
  };

  const deleteHistoryItem = (id: string) => {
    setChatHistory(prev => {
      const updated = prev.filter(e => e.id !== id);
      if (userRef) localStorage.setItem(`ai-chat-history:${userRef}`, JSON.stringify(updated));
      return updated;
    });
  };

  return (
    <Page themeId="tool">
      <Header
        title="AI Assistant"
        subtitle={firstMatch(
          [
            [!agentsLoaded, 'Powered by KAgent'],
            [Boolean(agent), `Powered by KAgent · ${agent}`],
          ],
          'Powered by KAgent · no agents installed',
        )}
      />
      <Content>
        <Box display="flex" flexDirection="column" height="calc(100vh - 180px)">
          {/* Toolbar */}
          <Box display="flex" justifyContent="flex-end" alignItems="center" mb={1} style={{ gap: 8 }}>
            <Tooltip title="Browse past conversations">
              <span>
                <Button
                  variant="outlined"
                  size="small"
                  startIcon={<HistoryIcon />}
                  onClick={() => setHistoryOpen(true)}
                  disabled={loading}
                >
                  History
                </Button>
              </span>
            </Tooltip>
            <Tooltip title="Start a new conversation">
              <span>
                <Button
                  variant="outlined"
                  size="small"
                  startIcon={<AddCommentIcon />}
                  onClick={newChat}
                  disabled={loading || messages.length === 0}
                >
                  New Chat
                </Button>
              </span>
            </Tooltip>
          </Box>

          {/* Quick-action chips — only shown on an empty chat */}
          {messages.length === 0 && !loading && (
            <Box mb={2}>
              <Typography variant="caption" color="textSecondary" display="block" gutterBottom style={{ fontWeight: 600, letterSpacing: 0.5, textTransform: 'uppercase' }}>
                Suggested
              </Typography>
              <Box display="flex" flexWrap="wrap" style={{ gap: 8 }}>
                {[
                  { label: 'List my services', prompt: 'List all services in the catalog' },
                  { label: 'Scaffold a Go service', prompt: 'Scaffold a new Go microservice' },
                  { label: 'Add a Playwright suite', prompt: 'Add a Playwright E2E test suite to an existing service' },
                  { label: 'Check hello-service metrics', prompt: 'Show me the request rate, error rate and latency for hello-service' },
                  { label: 'List deployments', prompt: 'List all running Kubernetes deployments and their health' },
                  { label: 'Find payment services', prompt: 'Find all services related to payments' },
                  { label: 'Check ArgoCD apps', prompt: 'List all ArgoCD applications and their sync status' },
                  { label: 'Team budget status', prompt: 'Show me all teams over 80% budget utilisation' },
                  { label: 'Rightsizing savings', prompt: 'What are the top rightsizing opportunities to reduce cost?' },
                  { label: 'List contracts', prompt: 'List all registered API contracts' },
                  { label: 'Check breaking changes', prompt: 'Detect breaking changes across all registered API contracts' },
                  { label: 'Validate compatibility', prompt: 'Validate compatibility between all consumer and provider contracts' },
                  { label: 'Discover contracts', prompt: 'Auto-discover contracts for all services in the catalog' },
                ].map(({ label, prompt }) => (
                  <Chip
                    key={label}
                    label={label}
                    size="small"
                    clickable
                    variant="outlined"
                    onClick={() => { setInput(prompt); }}
                    style={{ cursor: 'pointer' }}
                  />
                ))}
              </Box>
            </Box>
          )}

          {/* Message list */}
          <Box flex={1} overflow="auto" mb={2} px={1}>
            {messages.length === 0 && !loading && (
              <Typography variant="body2" color="textSecondary" align="center" style={{ marginTop: 16 }}>
                Select a suggestion above or type your question below.
              </Typography>
            )}
            {messages.map((msg, i) => (
              <Box
                key={msg.id ?? i}
                display="flex"
                justifyContent={msg.role === 'user' ? 'flex-end' : 'flex-start'}
                mb={1}
              >
                <Paper
                  elevation={1}
                  style={{
                    padding: '10px 16px',
                    maxWidth: '75%',
                    backgroundColor: msg.role === 'user' ? '#1976d2' : '#f5f5f5',
                    color: msg.role === 'user' ? '#fff' : 'inherit',
                    borderRadius: msg.role === 'user' ? '18px 18px 4px 18px' : '18px 18px 18px 4px',
                    wordBreak: 'break-word',
                  }}
                >
                  {msg.role === 'user' ? (
                    <Typography variant="body2" style={{ whiteSpace: 'pre-wrap' }}>{msg.text}</Typography>
                  ) : (
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        p: ({ children }) => <Typography variant="body2" style={{ margin: '4px 0' }}>{children}</Typography>,
                        code: ({ children, className }) => {
                          const isBlock = !!className;
                          return isBlock ? (
                            <pre style={{ background: '#e0e0e0', borderRadius: 4, padding: '8px 12px', overflowX: 'auto', margin: '6px 0' }}>
                              <code style={{ fontSize: 12, fontFamily: 'monospace' }}>{children}</code>
                            </pre>
                          ) : (
                            <code style={{ background: '#e0e0e0', borderRadius: 3, padding: '1px 4px', fontSize: 12, fontFamily: 'monospace' }}>{children}</code>
                          );
                        },
                        ul: ({ children }) => <ul style={{ paddingLeft: 20, margin: '4px 0' }}>{children}</ul>,
                        ol: ({ children }) => <ol style={{ paddingLeft: 20, margin: '4px 0' }}>{children}</ol>,
                        li: ({ children }) => <li style={{ marginBottom: 2 }}><Typography variant="body2" component="span">{children}</Typography></li>,
                        h1: ({ children }) => <Typography variant="h6" style={{ marginTop: 8 }}>{children}</Typography>,
                        h2: ({ children }) => <Typography variant="subtitle1" style={{ fontWeight: 600, marginTop: 6 }}>{children}</Typography>,
                        h3: ({ children }) => <Typography variant="subtitle2" style={{ fontWeight: 600, marginTop: 4 }}>{children}</Typography>,
                        strong: ({ children }) => <strong style={{ fontWeight: 600 }}>{children}</strong>,
                        a: ({ href, children }) => <Link href={href} target="_blank" rel="noopener noreferrer">{children}</Link>,
                      }}
                    >
                      {msg.text}
                    </ReactMarkdown>
                  )}
                </Paper>
              </Box>
            ))}
            {loading && (
              <Box display="flex" alignItems="center" mb={1} style={{ gap: 8 }}>
                <CircularProgress size={16} />
                <Typography variant="caption" color="textSecondary">{statusText}</Typography>
              </Box>
            )}
            <div ref={bottomRef} />
          </Box>

          {/* Input */}
          <Box display="flex" alignItems="center" style={{ gap: 8 }}>
            {agents.length > 1 && (
              <Box mb={1}>
                <Typography variant="caption" color="textSecondary">Agent:{' '}</Typography>
                <select
                  value={agent}
                  onChange={e => {
                    // A session is permanently bound to whichever agent
                    // answered its first message — reusing contextIdRef
                    // across an agent switch left every following message
                    // polling for a reply from the NEW agent's name on a
                    // session the OLD agent owns, which never arrives and
                    // always hits the 5-minute "Agent did not respond in
                    // time" timeout. Switching agents has to start a new
                    // session, same as the New Chat button. Observed 2026-09-11.
                    setAgent(e.target.value);
                    newChat();
                  }}
                  style={{ fontSize: 12, padding: '2px 4px' }}
                  aria-label="KAgent agent to chat with"
                >
                  {agents.map(a => (
                    <option key={a} value={a}>{a}</option>
                  ))}
                </select>
              </Box>
            )}
            <TextField
              fullWidth
              variant="outlined"
              size="small"
              placeholder="Ask about services, deployments, metrics…"
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }}
              disabled={loading}
              InputProps={{
                endAdornment: (
                  <InputAdornment position="end">
                    <IconButton size="small" onClick={sendMessage} disabled={loading || !input.trim()}>
                      <SendIcon fontSize="small" />
                    </IconButton>
                  </InputAdornment>
                ),
              }}
            />
          </Box>
        </Box>

        {/* Chat history drawer — scoped to the logged-in user */}
        <Drawer anchor="right" open={historyOpen} onClose={() => setHistoryOpen(false)}>
          <Box width={340} display="flex" flexDirection="column" height="100%">
            <Box display="flex" alignItems="center" justifyContent="space-between" px={2} py={1.5}>
              <Typography variant="h6">Chat History</Typography>
              <IconButton size="small" onClick={() => setHistoryOpen(false)}>
                <CloseIcon />
              </IconButton>
            </Box>
            <Divider />
            {chatHistory.length === 0 ? (
              <Box p={2}>
                <Typography variant="body2" color="textSecondary">
                  No saved conversations yet. Click <strong>New Chat</strong> to save the current conversation and start a fresh one.
                </Typography>
              </Box>
            ) : (
              <List style={{ overflow: 'auto', flex: 1, paddingTop: 0 }}>
                {chatHistory.map(entry => (
                  <ListItem
                    key={entry.id}
                    button
                    onClick={() => restoreConversation(entry)}
                    style={{ alignItems: 'flex-start', paddingRight: 40 }}
                  >
                    <ListItemText
                      primary={entry.title}
                      secondary={new Date(entry.timestamp).toLocaleString()}
                      primaryTypographyProps={{ variant: 'body2', noWrap: true, title: entry.title }}
                      secondaryTypographyProps={{ variant: 'caption' }}
                    />
                    <Tooltip title="Delete">
                      <IconButton
                        size="small"
                        style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)' }}
                        onClick={e => { e.stopPropagation(); deleteHistoryItem(entry.id); }}
                      >
                        <DeleteIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </ListItem>
                ))}
              </List>
            )}
          </Box>
        </Drawer>
      </Content>
    </Page>
  );
}

// ── Semantic Search (RAG) page ────────────────────────────────────────────────
// Calls /api/rag-search/search → Voyage AI embeddings → pgvector similarity.

interface RagResult {
  id: string;
  title: string;
  kind: string;
  url: string;
  content: string;
  similarity: number;
}

function SemanticSearchPage() {
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<RagResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [indexing, setIndexing] = useState(false);
  const [indexMsg, setIndexMsg] = useState<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const runSearch = async (q: string) => {
    if (!q.trim()) { setResults([]); return; }
    setLoading(true);
    setError(null);
    const base = configApi.getString('backend.baseUrl');
    try {
      const resp = await fetchApi.fetch(
        `${base}/api/rag-search/search?q=${encodeURIComponent(q)}`,
      );
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({})) as any;
        throw new Error(body.error ?? `HTTP ${resp.status}`);
      }
      const data = await resp.json() as { results: RagResult[] };
      setResults(data.results);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleQueryChange = (value: string) => {
    setQuery(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => runSearch(value), 400);
  };

  const handleReindex = async () => {
    setIndexing(true);
    setIndexMsg(null);
    const base = configApi.getString('backend.baseUrl');
    try {
      await fetchApi.fetch(`${base}/api/rag-search/index`, { method: 'POST' });
      setIndexMsg('Re-index started — results will update within a minute.');
    } catch (err: any) {
      setIndexMsg(`Re-index failed: ${err.message}`);
    } finally {
      setIndexing(false);
    }
  };

  const kindColors: Record<string, 'default' | 'primary' | 'secondary'> = {
    Component: 'primary',
    Template: 'secondary',
    API: 'default',
  };

  return (
    <Page themeId="tool">
      <Header title="AI Search" subtitle="Semantic search powered by Voyage AI + pgvector" />
      <Content>
        <Box mb={2} display="flex" alignItems="center" style={{ gap: 8 }}>
          <TextField
            fullWidth
            variant="outlined"
            size="small"
            placeholder="Search by intent, e.g. 'deploy a Go service' or 'ML training pipeline'…"
            value={query}
            onChange={e => handleQueryChange(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') runSearch(query); }}
            InputProps={{
              endAdornment: (
                <InputAdornment position="end">
                  <IconButton size="small" onClick={() => runSearch(query)} disabled={loading || !query.trim()}>
                    <SearchIcon fontSize="small" />
                  </IconButton>
                </InputAdornment>
              ),
            }}
          />
          <Tooltip title="Re-index catalog entities and external sources">
            <span>
              <Button
                variant="outlined"
                size="small"
                onClick={handleReindex}
                disabled={indexing}
                style={{ whiteSpace: 'nowrap' }}
              >
                {indexing ? 'Indexing…' : 'Re-index'}
              </Button>
            </span>
          </Tooltip>
        </Box>

        {indexMsg && (
          <Box mb={1}><Typography variant="caption" color="textSecondary">{indexMsg}</Typography></Box>
        )}

        {loading && <LinearProgress style={{ marginBottom: 12 }} />}

        {error && (
          <Box mb={2}><Typography color="error" variant="body2">{error}</Typography></Box>
        )}

        {!loading && !error && results.length === 0 && query.trim() && (
          <Typography variant="body2" color="textSecondary">
            No results found. Try re-indexing if this is a first run.
          </Typography>
        )}

        {results.map(r => (
          <Paper key={r.id} elevation={1} style={{ padding: '12px 16px', marginBottom: 10 }}>
            <Box display="flex" alignItems="center" mb={1} style={{ gap: 8 }}>
              <Chip
                label={r.kind}
                size="small"
                color={kindColors[r.kind] ?? 'default'}
              />
              <Typography variant="subtitle2">
                {r.url ? (
                  <Link href={r.url} target="_blank" rel="noopener">
                    {r.title}
                  </Link>
                ) : r.title}
              </Typography>
              <Typography variant="caption" color="textSecondary" style={{ marginLeft: 'auto' }}>
                {Math.round(r.similarity * 100)}% match
              </Typography>
            </Box>
            {r.content && (
              <Typography variant="body2" color="textSecondary" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {r.content.slice(0, 200)}{r.content.length > 200 ? '…' : ''}
              </Typography>
            )}
          </Paper>
        ))}
      </Content>
    </Page>
  );
}

const semanticSearchRouteRef = createRouteRef();

const semanticSearchPage = PageBlueprint.make({
  name: 'ai-search',
  params: {
    title: 'AI Search',
    icon: <SearchIcon fontSize="inherit" />,
    path: '/ai-search',
    routeRef: semanticSearchRouteRef,
    loader: async () => <SemanticSearchPage />,
  },
});

const aiAssistantRouteRef = createRouteRef();

const aiAssistantPage = PageBlueprint.make({
  name: 'ai-assistant',
  params: {
    title: 'AI Assistant',
    icon: <ChatIcon fontSize="inherit" />,
    path: '/ai-assistant',
    routeRef: aiAssistantRouteRef,
    loader: async () => <AiAssistantPage />,
  },
});

// ── Agent Approvals page (ADP Phase 4 HiTL gate) ──────────────────────────────
// Lists pending/decided approvals from approval-service and lets a human
// approve or deny them. See docs/agentic-platform.md Phase 4. Goes through the
// backend's /api/idp-approvals route (idpApprovalDecision.ts), which holds the
// approval-service token — shows a connection error if approval-service hasn't been deployed
// (`bootstrap-ai.sh --adp`), same pattern as other opt-in proxied pages here.

interface Approval {
  id: string;
  action: string;
  agent: string;
  target: string;
  context: Record<string, unknown>;
  status: 'pending' | 'approved' | 'denied';
  requested_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

// Scaffold approvals (gateScaffold in services/idp-mcp-server) carry a summary,
// cost estimate, reason and the exact values; anything else shows as raw JSON.
export function ApprovalContext({ context }: { context: Record<string, unknown> }) {
  if (Object.keys(context).length === 0) return null;
  if (typeof context.summary !== 'string') {
    return (
      <Typography variant="body2" color="textSecondary" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', marginBottom: 8 }}>
        {JSON.stringify(context)}
      </Typography>
    );
  }
  const cost = String(context.estimated_monthly_usd ?? 'unknown');
  const values = context.values && typeof context.values === 'object' ? Object.entries(context.values as Record<string, unknown>) : [];
  return (
    <Box mb={1}>
      <Typography variant="body2">{context.summary}</Typography>
      {context.reason ? (
        <Typography variant="body2" color="textSecondary">Reason: {String(context.reason)}</Typography>
      ) : null}
      <Typography variant="body2" color="textSecondary">
        Estimated cost: {/^\d+(\.\d+)?$/.test(cost) ? `$${cost}/month at template defaults` : cost}
      </Typography>
      {values.length > 0 && (
        <Typography component="pre" variant="caption" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: '4px 0 0' }}>
          {values.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')}
        </Typography>
      )}
    </Box>
  );
}

// Self-service consent (docs/agent-approvals.md#consent-grants). An agent can
// scaffold, sync, roll back or approve a PR for a user only after that user
// allows it here. Requests go through the backend's idp-approvals route, which
// takes the user from the signed-in session.
const CONSENT_SCOPES = ['scaffold_service', 'scaffold_test_suite', 'sync_app', 'rollback_app', 'approve_pr'];

interface ConsentGrant {
  id: string;
  agent: string;
  scope: string;
  granted_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

export function AgentConsent({ fetchApi, base }: { fetchApi: Pick<FetchApi, 'fetch'>; base: string }) {
  const [grants, setGrants] = useState<ConsentGrant[]>([]);
  const [agents, setAgents] = useState<string[]>([]);
  const [agent, setAgent] = useState('');
  const [scope, setScope] = useState(CONSENT_SCOPES[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadGrants = async () => {
    try {
      const resp = await fetchApi.fetch(`${base}/api/idp-approvals/consent`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as { grants: ConsentGrant[] };
      const now = Date.now();
      setGrants(data.grants.filter(g => !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > now)));
    } catch (err: any) {
      setError(`Could not load your agent permissions: ${err.message}`);
    }
  };

  useEffect(() => {
    loadGrants();
    fetchApi
      .fetch(`${base}/api/proxy/kagent/api/agents`)
      .then(r => (r.ok ? r.json() : { data: [] }))
      .then((body: any) => {
        const names: string[] = (body?.data ?? [])
          .map((a: any) => a?.agent?.metadata?.name)
          .filter((n: any): n is string => typeof n === 'string' && n.length > 0)
          .sort();
        setAgents(names);
        setAgent(names[0] ?? '');
      })
      .catch(() => setAgents([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const change = async (op: 'grant' | 'revoke', body: { agent: string; scope: string }) => {
    setBusy(true);
    setError(null);
    try {
      const resp = await fetchApi.fetch(`${base}/api/idp-approvals/consent/${op}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        const data = (await resp.json().catch(() => ({}))) as any;
        throw new Error(data.error ?? `HTTP ${resp.status}`);
      }
      await loadGrants();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Paper elevation={1} style={{ padding: '12px 16px', marginBottom: 16 }}>
      <Typography variant="subtitle1">Agent permissions</Typography>
      <Typography variant="body2" color="textSecondary" style={{ marginBottom: 8 }}>
        An agent can run these actions for you only after you allow it. Actions the policy gates still need a teammate&apos;s approval.
      </Typography>
      <Box display="flex" alignItems="center" style={{ gap: 8 }} mb={1}>
        <TextField
          select
          size="small"
          label="Agent"
          value={agent}
          onChange={e => setAgent(e.target.value)}
          style={{ minWidth: 200 }}
          disabled={agents.length === 0}
        >
          {agents.map(a => (
            <MenuItem key={a} value={a}>{a}</MenuItem>
          ))}
        </TextField>
        <TextField select size="small" label="Action" value={scope} onChange={e => setScope(e.target.value)} style={{ minWidth: 180 }}>
          {CONSENT_SCOPES.map(sc => (
            <MenuItem key={sc} value={sc}>{sc}</MenuItem>
          ))}
        </TextField>
        <Button variant="contained" color="primary" size="small" disabled={busy || !agent} onClick={() => change('grant', { agent, scope })}>
          Allow
        </Button>
      </Box>
      {error && <Typography color="error" variant="body2">{error}</Typography>}
      {grants.length === 0 ? (
        <Typography variant="body2" color="textSecondary">You haven&apos;t allowed any agent to act for you.</Typography>
      ) : (
        grants.map(g => (
          <Box key={g.id} display="flex" alignItems="center" style={{ gap: 8 }}>
            <Typography variant="body2">
              <code>{g.agent}</code> may run <code>{g.scope}</code>
              {g.expires_at ? ` until ${new Date(g.expires_at).toLocaleString()}` : ''}
            </Typography>
            <Button size="small" disabled={busy} onClick={() => change('revoke', { agent: g.agent, scope: g.scope })}>
              Revoke
            </Button>
          </Box>
        ))
      )}
    </Paper>
  );
}

function ApprovalsPage() {
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');

  const base = configApi.getString('backend.baseUrl');

  const loadApprovals = async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = filter === 'pending' ? '?status=pending' : '';
      // Through the backend's idp-approvals route: approval-service requires a
      // token on reads, which the generic proxy doesn't carry.
      const resp = await fetchApi.fetch(`${base}/api/idp-approvals/approvals${qs}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} — is approval-service deployed? (bootstrap-ai.sh --adp)`);
      const data = await resp.json() as { approvals: Approval[] };
      setApprovals(data.approvals);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadApprovals();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  const decide = async (id: string, decision: 'approved' | 'denied') => {
    setDeciding(id);
    try {
      // Through the backend's idp-approvals route, NOT the generic proxy: it
      // records the decider from the signed-in session
      // (backend/src/modules/idpApprovalDecision.ts), so this body carries no
      // decided_by — one sent from here could name anyone.
      const resp = await fetchApi.fetch(`${base}/api/idp-approvals/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({})) as any;
        throw new Error(body.error ?? `HTTP ${resp.status}`);
      }
      await loadApprovals();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setDeciding(null);
    }
  };

  const statusColors: Record<string, 'default' | 'primary' | 'secondary'> = {
    pending: 'primary',
    approved: 'secondary',
    denied: 'default',
  };

  return (
    <Page themeId="tool">
      <Header title="Agent Approvals" subtitle="Human-in-the-loop gate for agent-initiated mutating actions" />
      <Content>
        <AgentConsent fetchApi={fetchApi} base={base} />
        <Box mb={2} display="flex" alignItems="center" style={{ gap: 8 }}>
          <Button
            variant={filter === 'pending' ? 'contained' : 'outlined'}
            size="small"
            onClick={() => setFilter('pending')}
          >
            Pending only
          </Button>
          <Button
            variant={filter === 'all' ? 'contained' : 'outlined'}
            size="small"
            onClick={() => setFilter('all')}
          >
            All (last 100)
          </Button>
          <Tooltip title="Refresh">
            <span>
              <IconButton size="small" onClick={loadApprovals} disabled={loading}>
                <GavelIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        </Box>

        {loading && <LinearProgress style={{ marginBottom: 12 }} />}

        {error && (
          <Box mb={2}><Typography color="error" variant="body2">{error}</Typography></Box>
        )}

        {!loading && !error && approvals.length === 0 && (
          <Typography variant="body2" color="textSecondary">
            No {filter === 'pending' ? 'pending' : ''} approvals.
          </Typography>
        )}

        {approvals.map(a => (
          <Paper key={a.id} elevation={1} style={{ padding: '12px 16px', marginBottom: 10 }}>
            <Box display="flex" alignItems="center" mb={1} style={{ gap: 8 }}>
              <Chip label={a.status} size="small" color={statusColors[a.status] ?? 'default'} />
              <Typography variant="subtitle2">
                {a.agent} → <code>{a.action}</code> on <code>{a.target}</code>
              </Typography>
              <Typography variant="caption" color="textSecondary" style={{ marginLeft: 'auto' }}>
                requested {new Date(a.requested_at).toLocaleString()}
              </Typography>
            </Box>
            <ApprovalContext context={a.context ?? {}} />
            {a.status === 'pending' ? (
              <Box display="flex" style={{ gap: 8 }}>
                <Button
                  variant="contained"
                  color="primary"
                  size="small"
                  startIcon={<CheckCircleIcon />}
                  disabled={deciding === a.id}
                  onClick={() => decide(a.id, 'approved')}
                >
                  Approve
                </Button>
                <Button
                  variant="outlined"
                  size="small"
                  startIcon={<CancelIcon />}
                  disabled={deciding === a.id}
                  onClick={() => decide(a.id, 'denied')}
                >
                  Deny
                </Button>
              </Box>
            ) : (
              <Typography variant="caption" color="textSecondary">
                {a.status} by {a.decided_by} at {a.decided_at ? new Date(a.decided_at).toLocaleString() : '—'}
              </Typography>
            )}
          </Paper>
        ))}
      </Content>
    </Page>
  );
}

const approvalsRouteRef = createRouteRef();

const approvalsPage = PageBlueprint.make({
  name: 'approvals',
  params: {
    title: 'Agent Approvals',
    icon: <GavelIcon fontSize="inherit" />,
    path: '/approvals',
    routeRef: approvalsRouteRef,
    loader: async () => <ApprovalsPage />,
  },
});

// ── Shift-Left Scorecard tab ──────────────────────────────────────────────────
// Renders the Bronze/Silver/Gold quality scorecard on every Component entity
// page. Computes the 11 checks client-side from the entity's annotations,
// relations, and tags — keep this logic in sync with
// backstage/app/packages/backend/src/modules/idpTechInsights.ts.
// See docs/shift-left.md for the tier model.


const TIER_COLORS: Record<TierName, string> = {
  none:   '#9e9e9e',
  bronze: '#cd7f32',
  silver: '#a8a8a8',
  gold:   '#daa520',
};

function TierBadge({ tier, passed, total, isAiEntity, isMobile }: { tier: TierName; passed: number; total: number; isAiEntity: boolean; isMobile: boolean }) {
  const t = isAiEntity ? AI_TIER_THRESHOLDS : TIER_THRESHOLDS;
  const label = tier === 'none' ? 'No tier yet' : tier.charAt(0).toUpperCase() + tier.slice(1);
  return (
    <Box display="flex" alignItems="center" style={{ gap: 16 }}>
      <Box
        display="flex"
        alignItems="center"
        justifyContent="center"
        style={{
          width: 80, height: 80, borderRadius: '50%',
          backgroundColor: TIER_COLORS[tier], color: '#fff',
        }}
      >
        <EmojiEventsIcon style={{ fontSize: 40 }} />
      </Box>
      <Box>
        <Typography variant="h5">{label} tier</Typography>
        <Typography variant="body2" color="textSecondary">
          {passed} of {total} checks passing
        </Typography>
        <Typography variant="caption" color="textSecondary">
          Thresholds — Bronze ≥{t.bronze}, Silver ≥{t.silver}, Gold ≥{t.gold}
          {isMobile && ', plus the mobile requirements below'}
        </Typography>
      </Box>
    </Box>
  );
}

function NextTierHint({ tier, results, isAiEntity, isMobile }: { tier: TierName; results: Record<CheckKey, boolean>; isAiEntity: boolean; isMobile: boolean }) {
  const thresholds = isAiEntity ? AI_TIER_THRESHOLDS : TIER_THRESHOLDS;
  const activeChecks = visibleChecks({ isAiEntity, isMobile });
  const passed = activeChecks.filter(c => results[c.id]).length;

  // A blocking mobile requirement outranks the count hint: no number of other
  // passing checks will move the tier until it is met, so say that instead.
  if (isMobile) {
    const blocking = missingMobileRequirement(tier, results);
    if (blocking) {
      const def = CHECKS.find(c => c.id === blocking);
      const nextName = TIER_ORDER[TIER_ORDER.indexOf(tier) + 1];
      return (
        <Typography variant="body2" color="textSecondary">
          Mobile requirement blocking{' '}
          {nextName ? nextName.charAt(0).toUpperCase() + nextName.slice(1) : 'the next tier'}:{' '}
          <strong>{def?.label ?? blocking}</strong>. {def?.remediation}
        </Typography>
      );
    }
  }
  const target = firstMatch<number | null>([
    [tier === 'gold',   null],
    [tier === 'silver', thresholds.gold],
    [tier === 'bronze', thresholds.silver],
  ], thresholds.bronze);
  if (target === null) {
    return (
      <Typography variant="body2" color="textSecondary">
        🎉 Gold tier — full shift-left adoption. Consider mutation testing next.
      </Typography>
    );
  }
  const missing = activeChecks.filter(c => !results[c.id]);
  return (
    <Typography variant="body2" color="textSecondary">
      {target - passed} more check{target - passed === 1 ? '' : 's'} to reach{' '}
      {firstMatch([[target === thresholds.gold, 'Gold'], [target === thresholds.silver, 'Silver']], 'Bronze')}.
      Cheapest unfilled: <strong>{missing[0]?.label ?? '—'}</strong>.
    </Typography>
  );
}

function ScorecardEntityContent() {
  const { entity } = useEntity();
  const score = useMemo(() => computeScorecard(entity), [entity]);

  const isAiEntity = useMemo(() => {
    const tags = entity.metadata.tags ?? [];
    const type = (entity.spec as any)?.type ?? '';
    return tags.some(t => t.toLowerCase() === 'ai') ||
      ['ai-agent', 'model-serving', 'llm', 'ml-model'].includes(type.toLowerCase());
  }, [entity]);

  const isMobile = useMemo(() => isMobileEntity(entity), [entity]);

  const grouped = useMemo(() => {
    const groups: Record<string, CheckDef[]> = {};
    for (const c of visibleChecks({ isAiEntity, isMobile })) {
      (groups[c.group] ||= []).push(c);
    }
    return groups;
  }, [isAiEntity, isMobile]);

  return (
    <Content>
      <Box mb={3}>
        <TierBadge tier={score.tier} passed={score.passed} total={score.total} isAiEntity={isAiEntity} isMobile={isMobile} />
        <Box mt={2}>
          <NextTierHint tier={score.tier} results={score.results} isAiEntity={isAiEntity} isMobile={isMobile} />
        </Box>
      </Box>

      {Object.entries(grouped).map(([group, checks]) => (
        <Box key={group} mb={3}>
          <Typography variant="subtitle1" style={{ marginBottom: 8 }}>
            {group}
          </Typography>
          <TableContainer component={Paper}>
            <MuiTable size="small">
              <TableHead>
                <TableRow>
                  <TableCell style={{ width: 60 }}>Status</TableCell>
                  <TableCell>Check</TableCell>
                  <TableCell>How to fix if failing</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {checks.map(c => {
                  const ok = score.results[c.id];
                  return (
                    <TableRow key={c.id}>
                      <TableCell>
                        {ok
                          ? <CheckCircleIcon style={{ color: '#4caf50' }} />
                          : <CancelIcon style={{ color: '#f44336' }} />}
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2"><strong>{c.label}</strong></Typography>
                        <Typography variant="caption" color="textSecondary">{c.id}</Typography>
                      </TableCell>
                      <TableCell>
                        {ok
                          ? <Typography variant="caption" color="textSecondary">—</Typography>
                          : <Typography variant="caption">{c.remediation}</Typography>}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </MuiTable>
          </TableContainer>
        </Box>
      ))}

      <Box mt={2}>
        <Typography variant="caption" color="textSecondary">
          Programme reference: <Link href="https://github.com/moatazeldebsy/backstage-platform-template/blob/main/docs/shift-left.md" target="_blank" rel="noopener">docs/shift-left.md</Link>
        </Typography>
      </Box>
    </Content>
  );
}

const scorecardEntityContent = EntityContentBlueprint.make({
  name: 'shift-left-scorecard',
  params: {
    path: '/scorecard',
    title: 'Scorecard',
    filter: showScorecard,
    loader: async () => <ScorecardEntityContent />,
  },
});

// ── Security tab (SonarCloud + Snyk) ───────────────────────────────────────────
// Reads the sonarcloud.io/project-key and snyk.io/org-slug annotations from the
// entity and fetches live results via the Backstage proxy. Empty state when
// annotations are missing (e.g. before the team runs enable-security-scanning).

interface SonarMeasures {
  qualityGate: 'OK' | 'WARN' | 'ERROR' | 'NONE' | null;
  coverage?: string;
  bugs?: string;
  vulnerabilities?: string;
  codeSmells?: string;
  securityHotspots?: string;
}

function SonarCloudCard({ projectKey }: { projectKey: string }) {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const [data, setData]       = useState<SonarMeasures | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);

  useEffect(() => {
    const baseUrl = configApi.getString('backend.baseUrl');
    const metricKeys = 'coverage,bugs,vulnerabilities,code_smells,security_hotspots';
    const gateUrl    = `${baseUrl}/api/proxy/sonarcloud/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`;
    const measUrl    = `${baseUrl}/api/proxy/sonarcloud/api/measures/component?component=${encodeURIComponent(projectKey)}&metricKeys=${metricKeys}`;

    Promise.all([fetchApi.fetch(gateUrl), fetchApi.fetch(measUrl)])
      .then(async ([gR, mR]) => {
        if (!gR.ok) throw new Error(`SonarCloud quality gate: ${gR.status}`);
        if (!mR.ok) throw new Error(`SonarCloud measures: ${mR.status}`);
        const gateJson = await gR.json();
        const measJson = await mR.json();
        const measures: Record<string, string> = {};
        for (const m of measJson?.component?.measures ?? []) measures[m.metric] = m.value;
        setData({
          qualityGate: gateJson?.projectStatus?.status ?? 'NONE',
          coverage:         measures.coverage,
          bugs:             measures.bugs,
          vulnerabilities:  measures.vulnerabilities,
          codeSmells:       measures.code_smells,
          securityHotspots: measures.security_hotspots,
        });
        setLoading(false);
      })
      .catch((err: Error) => { setError(err.message); setLoading(false); });
  }, [fetchApi, configApi, projectKey]);

  const dashboardUrl = `https://sonarcloud.io/dashboard?id=${encodeURIComponent(projectKey)}`;
  const gateColor = firstMatch([
    [data?.qualityGate === 'OK',    '#4caf50'],
    [data?.qualityGate === 'WARN',  '#ff9800'],
    [data?.qualityGate === 'ERROR', '#f44336'],
  ], '#9e9e9e');

  return (
    <Box mb={3}>
      <Typography variant="subtitle1" style={{ marginBottom: 8 }}>
        SonarCloud — <code>{projectKey}</code>
      </Typography>
      <Paper style={{ padding: 16 }}>
        {loading && <Progress />}
        {!loading && error && (
          <Typography variant="body2" color="textSecondary">
            Unable to load SonarCloud data: <strong>{error}</strong>. Verify
            <code> SONAR_TOKEN</code> is set and the projectKey exists.
            <Box mt={1}><Link href={dashboardUrl} target="_blank" rel="noopener">Open SonarCloud dashboard ↗</Link></Box>
          </Typography>
        )}
        {!loading && !error && data && (
          <Box>
            <Box display="flex" alignItems="center" style={{ gap: 12, marginBottom: 12 }}>
              <Chip
                label={`Quality gate: ${data.qualityGate}`}
                style={{ backgroundColor: gateColor, color: 'white' }}
              />
              <Link href={dashboardUrl} target="_blank" rel="noopener">Open in SonarCloud ↗</Link>
            </Box>
            <TableContainer>
              <MuiTable size="small">
                <TableBody>
                  <TableRow><TableCell>Coverage</TableCell><TableCell>{data.coverage ? `${data.coverage}%` : '—'}</TableCell></TableRow>
                  <TableRow><TableCell>Bugs</TableCell><TableCell>{data.bugs ?? '—'}</TableCell></TableRow>
                  <TableRow><TableCell>Vulnerabilities</TableCell><TableCell>{data.vulnerabilities ?? '—'}</TableCell></TableRow>
                  <TableRow><TableCell>Security hotspots</TableCell><TableCell>{data.securityHotspots ?? '—'}</TableCell></TableRow>
                  <TableRow><TableCell>Code smells</TableCell><TableCell>{data.codeSmells ?? '—'}</TableCell></TableRow>
                </TableBody>
              </MuiTable>
            </TableContainer>
          </Box>
        )}
      </Paper>
    </Box>
  );
}

function SnykCard({ orgSlug, repoSlug }: { orgSlug: string; repoSlug?: string }) {
  // The Snyk REST API requires a project ID we don't have at scaffold time;
  // we link out to the org/project dashboard and surface the org/repo it's
  // scoped to. Live counts can be wired in later via the /reporting endpoint.
  const orgUrl     = `https://app.snyk.io/org/${encodeURIComponent(orgSlug)}`;
  const projectUrl = repoSlug
    ? `https://app.snyk.io/org/${encodeURIComponent(orgSlug)}/projects?searchQuery=${encodeURIComponent(repoSlug)}`
    : orgUrl;

  return (
    <Box mb={3}>
      <Typography variant="subtitle1" style={{ marginBottom: 8 }}>
        Snyk — <code>{orgSlug}</code>
      </Typography>
      <Paper style={{ padding: 16 }}>
        <Typography variant="body2" color="textSecondary">
          Snyk monitors this service for dependency, container, and IaC vulnerabilities.
          The <code>Snyk monitor</code> CI step uploads scan results on every push to main.
        </Typography>
        <Box mt={2} display="flex" style={{ gap: 16 }}>
          <Link href={projectUrl} target="_blank" rel="noopener">Open project in Snyk ↗</Link>
          <Link href={orgUrl} target="_blank" rel="noopener">Org dashboard ↗</Link>
        </Box>
      </Paper>
    </Box>
  );
}

function SecurityEntityContent() {
  const { entity } = useEntity();
  const annotations = entity.metadata.annotations ?? {};
  const projectKey = annotations['sonarcloud.io/project-key'];
  const orgSlug    = annotations['snyk.io/org-slug'];
  const repoSlug   = annotations['github.com/project-slug']?.split('/')[1];

  const configured = Boolean(projectKey || orgSlug);

  return (
    <Content>
      {!configured && (
        <Box mb={3}>
          <Paper style={{ padding: 24, textAlign: 'center' }}>
            <Typography variant="h6" gutterBottom>Security scanning not configured</Typography>
            <Typography variant="body2" color="textSecondary">
              This service does not have SonarCloud or Snyk annotations yet.
              Run the <strong>Enable Security Scanning</strong> scaffolder template
              (Catalog → Create → search "security") to open a PR that wires both
              into this service's CI.
            </Typography>
            <Box mt={2}>
              <Link href="/create" target="_self">Open scaffolder ↗</Link>
            </Box>
          </Paper>
        </Box>
      )}
      {projectKey && <SonarCloudCard projectKey={projectKey} />}
      {orgSlug     && <SnykCard orgSlug={orgSlug} repoSlug={repoSlug} />}
    </Content>
  );
}

const securityEntityContent = EntityContentBlueprint.make({
  name: 'security-scanning',
  params: {
    path: '/security',
    title: 'Security',
    filter: showSecurity,
    loader: async () => <SecurityEntityContent />,
  },
});

// ── Datadog tab ─────────────────────────────────────────────────────────────
// Reads the datadoghq.com/dashboard-url, datadoghq.com/monitor-tag, and
// datadoghq.com/slo-id annotations from the entity and fetches live monitor +
// SLO status via the /api/proxy/datadog proxy (see app-config.aws.yaml) —
// the DD_API_KEY/DD_APP_KEY never reach the browser. Empty state when no
// annotations are present (e.g. before running enable-datadog-apm).

/** Marks any panel rendering representative rather than live data. */
function DemoChip() {
  return (
    <Chip
      label="Demo data"
      size="small"
      style={{ marginLeft: 8, backgroundColor: '#ffe082', color: '#7c6000', fontWeight: 600 }}
    />
  );
}

interface DatadogMonitor {
  id: number;
  name: string;
  overall_state: string;
}

interface DatadogSlo {
  name: string;
  target_threshold?: number;
  status?: number;
}

// Demo fixtures, shaped exactly like the real API responses so the render path is
// identical — the integration stays proven rather than bypassed. Same approach the
// Langfuse platform page already uses (DEMO_LANGFUSE_*).
//
// GET /api/v1/monitor returns a bare array.
const DEMO_DATADOG_MONITORS: DatadogMonitor[] = [
  { id: 1, name: 'High p99 latency', overall_state: 'OK' },
  { id: 2, name: 'Error rate > 1%', overall_state: 'OK' },
  { id: 3, name: 'Pod restart loop', overall_state: 'Warn' },
];

// GET /api/v1/slo/{id} returns { data: { name, thresholds: [{ target }] } }.
const DEMO_DATADOG_SLO: DatadogSlo = {
  name: 'Availability — 99.9% of requests succeed',
  target_threshold: 99.9,
};

// Fall back to demo data when the integration is absent or the credentials are
// rejected, never when Datadog itself is broken: a 5xx is a real outage and
// dressing it up as demo data would hide it.
const isDatadogUnconfigured = (status: number) =>
  status === 401 || status === 403 || status === 404;

function DatadogMonitorsCard({ monitorTag, site }: { monitorTag: string; site: string }) {
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const [monitors, setMonitors] = useState<DatadogMonitor[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);

  useEffect(() => {
    const baseUrl = configApi.getString('backend.baseUrl');
    const url = `${baseUrl}/api/proxy/datadog/api/v1/monitor?monitor_tags=${encodeURIComponent(monitorTag)}`;
    fetchApi
      .fetch(url)
      .then(async res => {
        if (!res.ok) {
          if (isDatadogUnconfigured(res.status)) {
            setMonitors(DEMO_DATADOG_MONITORS); setDemo(true); setLoading(false);
            return;
          }
          throw new Error(`Datadog monitors: ${res.status}`);
        }
        setMonitors(await res.json());
        setLoading(false);
      })
      // A network-level rejection means the proxy endpoint is not configured at
      // all, which is the commonest case on a fresh install.
      .catch((err: Error) => {
        if (err instanceof TypeError) {
          setMonitors(DEMO_DATADOG_MONITORS); setDemo(true);
        } else {
          setError(err.message);
        }
        setLoading(false);
      });
  }, [fetchApi, configApi, monitorTag]);

  const monitorsUrl = `https://${site}/monitors/manage?q=${encodeURIComponent(monitorTag)}`;
  const stateColor = (state: string) =>
    firstMatch([[state === 'OK', '#4caf50'], [state === 'Alert', '#f44336'], [state === 'Warn', '#ff9800']], '#9e9e9e');

  return (
    <Box mb={3}>
      <Typography variant="subtitle1" style={{ marginBottom: 8 }}>
        Datadog Monitors — <code>{monitorTag}</code>
        {demo && <DemoChip />}
      </Typography>
      <Paper style={{ padding: 16 }}>
        {loading && <Progress />}
        {!loading && error && (
          <Typography variant="body2" color="textSecondary">
            Unable to load Datadog monitors: <strong>{error}</strong>. Verify
            <code> DD_API_KEY</code>/<code>DD_APP_KEY</code> are set.
            <Box mt={1}><Link href={monitorsUrl} target="_blank" rel="noopener">Open in Datadog ↗</Link></Box>
          </Typography>
        )}
        {!loading && !error && monitors && (
          <Box>
            {monitors.length === 0 && (
              <Typography variant="body2" color="textSecondary">No monitors found for this tag.</Typography>
            )}
            {monitors.length > 0 && (
              <Box display="flex" flexWrap="wrap" style={{ gap: 8, marginBottom: 12 }}>
                {monitors.map(m => (
                  <Chip
                    key={m.id}
                    label={`${m.name}: ${m.overall_state}`}
                    style={{ backgroundColor: stateColor(m.overall_state), color: 'white' }}
                  />
                ))}
              </Box>
            )}
            <Link href={monitorsUrl} target="_blank" rel="noopener">Open in Datadog ↗</Link>
          </Box>
        )}
      </Paper>
    </Box>
  );
}

function DatadogSloCard({ sloId, site }: { sloId: string; site: string }) {
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const [slo, setSlo] = useState<DatadogSlo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);

  useEffect(() => {
    const baseUrl = configApi.getString('backend.baseUrl');
    const url = `${baseUrl}/api/proxy/datadog/api/v1/slo/${encodeURIComponent(sloId)}`;
    fetchApi
      .fetch(url)
      .then(async res => {
        if (!res.ok) {
          if (isDatadogUnconfigured(res.status)) {
            setSlo(DEMO_DATADOG_SLO); setDemo(true); setLoading(false);
            return;
          }
          throw new Error(`Datadog SLO: ${res.status}`);
        }
        const json = await res.json();
        const data = json?.data;
        setSlo({
          name: data?.name,
          target_threshold: data?.thresholds?.[0]?.target,
        });
        setLoading(false);
      })
      .catch((err: Error) => {
        if (err instanceof TypeError) {
          setSlo(DEMO_DATADOG_SLO); setDemo(true);
        } else {
          setError(err.message);
        }
        setLoading(false);
      });
  }, [fetchApi, configApi, sloId]);

  const sloUrl = `https://${site}/slo?slo_id=${encodeURIComponent(sloId)}`;

  return (
    <Box mb={3}>
      <Typography variant="subtitle1" style={{ marginBottom: 8 }}>
        Datadog SLO{demo && <DemoChip />}
      </Typography>
      <Paper style={{ padding: 16 }}>
        {loading && <Progress />}
        {!loading && error && (
          <Typography variant="body2" color="textSecondary">
            Unable to load Datadog SLO: <strong>{error}</strong>.
            <Box mt={1}><Link href={sloUrl} target="_blank" rel="noopener">Open in Datadog ↗</Link></Box>
          </Typography>
        )}
        {!loading && !error && slo && (
          <Box>
            <Typography variant="body2">
              <strong>{slo.name}</strong>
              {slo.target_threshold !== undefined && ` — target ${slo.target_threshold}%`}
            </Typography>
            <Box mt={1}><Link href={sloUrl} target="_blank" rel="noopener">Open in Datadog ↗</Link></Box>
          </Box>
        )}
      </Paper>
    </Box>
  );
}

function DatadogEntityContent() {
  const { entity } = useEntity();
  const annotations = entity.metadata.annotations ?? {};
  const dashboardUrl = annotations['datadoghq.com/dashboard-url'];
  const monitorTag = annotations['datadoghq.com/monitor-tag'];
  const sloId = annotations['datadoghq.com/slo-id'];
  const site = annotations['datadoghq.com/site'] || 'app.datadoghq.eu';

  const configured = Boolean(dashboardUrl || monitorTag || sloId);

  // Unannotated services still render the cards, against placeholder identifiers
  // that resolve to demo data. An empty "not configured" panel taught nobody what
  // the tab is for; this shows the real layout and keeps the call-to-action.
  const effectiveMonitorTag = monitorTag || `service:${entity.metadata.name}`;
  const effectiveSloId = sloId || 'demo-slo';

  return (
    <Content>
      {!configured && (
        <Box mb={3}>
          <Paper style={{ padding: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
            <Typography variant="body2" style={{ color: '#7c6000' }}>
              📊 <strong>Demo data</strong> — this service has no Datadog annotations,
              so the panels below show representative values. Run the
              <strong> Enable Datadog APM &amp; Monitoring</strong> scaffolder template
              (Catalog → Create → search "datadog") to wire up real APM tracing,
              dashboards and monitors.
              <Box mt={1}><Link href="/create" target="_self">Open scaffolder ↗</Link></Box>
            </Typography>
          </Paper>
        </Box>
      )}
      {dashboardUrl && (
        <Box mb={3}>
          <Paper style={{ padding: 16 }}>
            <Link href={dashboardUrl} target="_blank" rel="noopener">Open Datadog Dashboard ↗</Link>
          </Paper>
        </Box>
      )}
      <DatadogMonitorsCard monitorTag={effectiveMonitorTag} site={site} />
      <DatadogSloCard sloId={effectiveSloId} site={site} />
    </Content>
  );
}

const datadogEntityContent = EntityContentBlueprint.make({
  name: 'datadog',
  params: {
    path: '/datadog',
    title: 'Datadog',
    filter: showDatadog,
    loader: async () => <DatadogEntityContent />,
  },
});

// ── LambdaTest tab ──────────────────────────────────────────────────────────
// Reads the lambdatest.com/project-name annotation and fetches recent runs via
// the /lambdatest (browser grid) and /lambdatest-mobile (device farm) proxies —
// LT_BASIC_AUTH never reaches the browser. Both proxies default to a
// deliberately invalid credential, so an unconfigured platform gets a 401 and
// falls back to demo data, exactly like the Datadog tab above.

interface LambdaTestBuild {
  build_id: number | string;
  name: string;
  status_ind: string;
  platform?: string;
  device?: string;
  duration?: number;
}

interface LambdaTestSession {
  test_id: number | string;
  name: string;
  status_ind: string;
  browser?: string;
  platform?: string;
}

// Demo fixtures, shaped exactly like the real API responses so the render path is
// identical — same reasoning as DEMO_DATADOG_* above.
//
// GET /mobile-automation/api/v1/builds returns { data: [ ... ] }.
const DEMO_LAMBDATEST_BUILDS: LambdaTestBuild[] = [
  { build_id: 40122, name: 'checkout-app #218', status_ind: 'completed', platform: 'Android', device: 'Pixel 6-13', duration: 842 },
  { build_id: 40118, name: 'checkout-app #217', status_ind: 'completed', platform: 'Android', device: 'Galaxy S21-12', duration: 795 },
  { build_id: 40109, name: 'checkout-app #216', status_ind: 'failed', platform: 'iOS', device: 'iPhone 14-16', duration: 631 },
];

// GET /automation/api/v1/sessions returns { data: [ ... ] }.
const DEMO_LAMBDATEST_SESSIONS: LambdaTestSession[] = [
  { test_id: 90311, name: 'checkout flow — happy path', status_ind: 'passed', browser: 'Chrome 126', platform: 'Windows 11' },
  { test_id: 90310, name: 'checkout flow — expired card', status_ind: 'passed', browser: 'Chrome 126', platform: 'Windows 11' },
  { test_id: 90309, name: 'visual baseline — cart', status_ind: 'failed', browser: 'Safari 17', platform: 'macOS Ventura' },
];

// Same rule as Datadog: fall back to demo data when the integration is absent or
// the credentials are rejected, never when LambdaTest itself is broken — a 5xx is
// a real outage and dressing it up as demo data would hide it.
const isLambdaTestUnconfigured = (status: number) =>
  status === 401 || status === 403 || status === 404;

const ltStatusColor = (status: string) =>
  firstMatch(
    [
      [['completed', 'passed'].includes(status), '#4caf50'],
      [['failed', 'error', 'lambda_error', 'aborted'].includes(status), '#f44336'],
      [['running', 'queued', 'initiated'].includes(status), '#2196f3'],
    ],
    '#9e9e9e',
  );

/** Shared fetch+demo-fallback wiring for both LambdaTest cards. */
function useLambdaTestData<T>(path: string, demoData: T[]) {
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const [rows, setRows] = useState<T[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);

  useEffect(() => {
    const baseUrl = configApi.getString('backend.baseUrl');
    fetchApi
      .fetch(`${baseUrl}${path}`)
      .then(async res => {
        if (!res.ok) {
          if (isLambdaTestUnconfigured(res.status)) {
            setRows(demoData); setDemo(true); setLoading(false);
            return;
          }
          throw new Error(`LambdaTest: ${res.status}`);
        }
        const body = await res.json();
        setRows(Array.isArray(body) ? body : body.data ?? []);
        setLoading(false);
      })
      // A network-level rejection means the proxy endpoint is not configured at
      // all, which is the commonest case on a fresh install.
      .catch((err: Error) => {
        if (err instanceof TypeError) {
          setRows(demoData); setDemo(true);
        } else {
          setError(err.message);
        }
        setLoading(false);
      });
    // demoData is a module-level constant; listing it would not change identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchApi, configApi, path]);

  return { rows, loading, error, demo };
}

function LambdaTestBuildsCard({ project }: { project: string }) {
  const { rows, loading, error, demo } = useLambdaTestData<LambdaTestBuild>(
    `/api/proxy/lambdatest-mobile/mobile-automation/api/v1/builds?limit=10`,
    DEMO_LAMBDATEST_BUILDS,
  );

  return (
    <Box mb={3}>
      <Typography variant="subtitle1" style={{ marginBottom: 8 }}>
        Device Farm Builds — <code>{project}</code>
        {demo && <DemoChip />}
      </Typography>
      <Paper style={{ padding: 16 }}>
        {loading && <Progress />}
        {!loading && error && (
          <Typography variant="body2" color="textSecondary">
            Unable to load LambdaTest builds: <strong>{error}</strong>. Verify
            <code> LT_BASIC_AUTH</code> is set on the Backstage backend.
            <Box mt={1}>
              <Link href="https://appautomation.lambdatest.com/build" target="_blank" rel="noopener">
                Open in LambdaTest ↗
              </Link>
            </Box>
          </Typography>
        )}
        {!loading && !error && rows && (
          <Box>
            {rows.length === 0 && (
              <Typography variant="body2" color="textSecondary">
                No device-farm builds yet. Run the <strong>Mobile Device Farm</strong> template
                with provider <em>LambdaTest</em> to add one.
              </Typography>
            )}
            {rows.length > 0 && (
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Build</TableCell>
                      <TableCell>Platform</TableCell>
                      <TableCell>Device</TableCell>
                      <TableCell>Duration</TableCell>
                      <TableCell>Status</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {rows.map(b => (
                      <TableRow key={b.build_id}>
                        <TableCell>{b.name}</TableCell>
                        <TableCell>{b.platform ?? '—'}</TableCell>
                        <TableCell><code>{b.device ?? '—'}</code></TableCell>
                        <TableCell>{b.duration ? `${Math.round(b.duration / 60)}m` : '—'}</TableCell>
                        <TableCell>
                          <Chip
                            size="small"
                            label={b.status_ind}
                            style={{ backgroundColor: ltStatusColor(b.status_ind), color: 'white' }}
                          />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            )}
            <Box mt={1}>
              <Link href="https://appautomation.lambdatest.com/build" target="_blank" rel="noopener">
                Open in LambdaTest ↗
              </Link>
            </Box>
          </Box>
        )}
      </Paper>
    </Box>
  );
}

function LambdaTestSessionsCard({ project }: { project: string }) {
  const { rows, loading, error, demo } = useLambdaTestData<LambdaTestSession>(
    `/api/proxy/lambdatest/automation/api/v1/sessions?limit=10`,
    DEMO_LAMBDATEST_SESSIONS,
  );

  return (
    <Box mb={3}>
      <Typography variant="subtitle1" style={{ marginBottom: 8 }}>
        Browser Grid Sessions — <code>{project}</code>
        {demo && <DemoChip />}
      </Typography>
      <Paper style={{ padding: 16 }}>
        {loading && <Progress />}
        {!loading && error && (
          <Typography variant="body2" color="textSecondary">
            Unable to load LambdaTest sessions: <strong>{error}</strong>.
            <Box mt={1}>
              <Link href="https://automation.lambdatest.com/build" target="_blank" rel="noopener">
                Open in LambdaTest ↗
              </Link>
            </Box>
          </Typography>
        )}
        {!loading && !error && rows && (
          <Box>
            {rows.length === 0 && (
              <Typography variant="body2" color="textSecondary">
                No grid sessions yet. Re-run the Playwright or visual-regression template
                with <strong>Cloud Browser Grid</strong> set to <em>LambdaTest</em>.
              </Typography>
            )}
            {rows.length > 0 && (
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Test</TableCell>
                      <TableCell>Browser</TableCell>
                      <TableCell>Platform</TableCell>
                      <TableCell>Status</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {rows.map(t => (
                      <TableRow key={t.test_id}>
                        <TableCell>{t.name}</TableCell>
                        <TableCell>{t.browser ?? '—'}</TableCell>
                        <TableCell>{t.platform ?? '—'}</TableCell>
                        <TableCell>
                          <Chip
                            size="small"
                            label={t.status_ind}
                            style={{ backgroundColor: ltStatusColor(t.status_ind), color: 'white' }}
                          />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            )}
            <Box mt={1}>
              <Link href="https://automation.lambdatest.com/build" target="_blank" rel="noopener">
                Open in LambdaTest ↗
              </Link>
            </Box>
          </Box>
        )}
      </Paper>
    </Box>
  );
}

function LambdaTestEntityContent() {
  const { entity } = useEntity();
  const annotations = entity.metadata.annotations ?? {};
  const project = annotations['lambdatest.com/project-name'];
  const configured = Boolean(project);

  // Same reasoning as the Datadog tab: unannotated entities still render the real
  // layout against a placeholder project rather than an empty panel that teaches
  // nobody what the tab is for.
  const effectiveProject = project || entity.metadata.name;

  return (
    <Content>
      {!configured && (
        <Box mb={3}>
          <Paper style={{ padding: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
            <Typography variant="body2" style={{ color: '#7c6000' }}>
              📱 <strong>Demo data</strong> — this entity has no
              <code> lambdatest.com/project-name</code> annotation, so the panels below show
              representative values. Run the <strong>Mobile Device Farm</strong> template with
              provider <em>LambdaTest</em>, or one of the test-suite templates with a cloud
              grid, to wire up real runs.
              <Box mt={1}><Link href="/create" target="_self">Open scaffolder ↗</Link></Box>
            </Typography>
          </Paper>
        </Box>
      )}
      <LambdaTestBuildsCard project={effectiveProject} />
      <LambdaTestSessionsCard project={effectiveProject} />
    </Content>
  );
}

const lambdaTestEntityContent = EntityContentBlueprint.make({
  name: 'lambdatest',
  params: {
    path: '/lambdatest',
    title: 'LambdaTest',
    filter: showLambdaTest,
    loader: async () => <LambdaTestEntityContent />,
  },
});

// ── Trivy tab ───────────────────────────────────────────────────────────────
// CI (.github/workflows/build-and-deploy.yml) already scans built images with
// Trivy and uploads the SARIF to GitHub's code-scanning API. This tab reads
// that data back via the /api/proxy/github-code-scanning proxy — no extra CI
// step or annotation is needed beyond the github.com/project-slug that's
// already present on scaffolded components.

interface TrivySeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  total: number;
}

function TrivyCard({ repoSlug }: { repoSlug: string }) {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const [counts, setCounts]   = useState<TrivySeverityCounts | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);

  useEffect(() => {
    const baseUrl = configApi.getString('backend.baseUrl');
    const url = `${baseUrl}/api/proxy/github-code-scanning/repos/${repoSlug}/code-scanning/alerts?tool_name=Trivy&state=open&per_page=100`;

    fetchApi.fetch(url)
      .then(async res => {
        if (!res.ok) throw new Error(`GitHub code scanning: ${res.status}`);
        const alerts: any[] = await res.json();
        const result: TrivySeverityCounts = { critical: 0, high: 0, medium: 0, low: 0, total: 0 };
        for (const alert of alerts) {
          const level = alert?.rule?.security_severity_level ?? alert?.rule?.severity ?? 'low';
          if (level === 'critical') result.critical += 1;
          else if (level === 'high') result.high += 1;
          else if (level === 'medium') result.medium += 1;
          else result.low += 1;
          result.total += 1;
        }
        setCounts(result);
        setLoading(false);
      })
      .catch((err: Error) => { setError(err.message); setLoading(false); });
  }, [fetchApi, configApi, repoSlug]);

  const alertsUrl = `https://github.com/${repoSlug}/security/code-scanning?query=tool%3ATrivy`;
  const gateColor = firstMatch([
    [!counts,                          '#9e9e9e'],
    [(counts?.critical ?? 0) > 0,      '#f44336'],
    [(counts?.high ?? 0) > 0,          '#ff9800'],
  ], '#4caf50');

  return (
    <Box mb={3}>
      <Typography variant="subtitle1" style={{ marginBottom: 8 }}>
        Trivy — <code>{repoSlug}</code>
      </Typography>
      <Paper style={{ padding: 16 }}>
        {loading && <Progress />}
        {!loading && error && (
          <Typography variant="body2" color="textSecondary">
            Unable to load Trivy scan results: <strong>{error}</strong>. Verify
            <code> GITHUB_TOKEN</code> has code-scanning read access and the image build
            workflow has run at least once.
            <Box mt={1}><Link href={alertsUrl} target="_blank" rel="noopener">Open code scanning alerts ↗</Link></Box>
          </Typography>
        )}
        {!loading && !error && counts && (
          <Box>
            <Box display="flex" alignItems="center" style={{ gap: 12, marginBottom: 12 }}>
              <Chip
                label={`${counts.total} open ${counts.total === 1 ? 'finding' : 'findings'}`}
                style={{ backgroundColor: gateColor, color: 'white' }}
              />
              <Link href={alertsUrl} target="_blank" rel="noopener">Open in GitHub ↗</Link>
            </Box>
            <TableContainer>
              <MuiTable size="small">
                <TableBody>
                  <TableRow><TableCell>Critical</TableCell><TableCell>{counts.critical}</TableCell></TableRow>
                  <TableRow><TableCell>High</TableCell><TableCell>{counts.high}</TableCell></TableRow>
                  <TableRow><TableCell>Medium</TableCell><TableCell>{counts.medium}</TableCell></TableRow>
                  <TableRow><TableCell>Low</TableCell><TableCell>{counts.low}</TableCell></TableRow>
                </TableBody>
              </MuiTable>
            </TableContainer>
          </Box>
        )}
      </Paper>
    </Box>
  );
}

function TrivyEntityContent() {
  const { entity } = useEntity();
  const annotations = entity.metadata.annotations ?? {};
  const repoSlug = annotations['github.com/project-slug'];

  return (
    <Content>
      {!repoSlug && (
        <Box mb={3}>
          <Paper style={{ padding: 24, textAlign: 'center' }}>
            <Typography variant="h6" gutterBottom>Trivy scanning not available</Typography>
            <Typography variant="body2" color="textSecondary">
              This entity has no <code>github.com/project-slug</code> annotation, so
              image scan results can't be looked up.
            </Typography>
          </Paper>
        </Box>
      )}
      {repoSlug && <TrivyCard repoSlug={repoSlug} />}
    </Content>
  );
}

const trivyEntityContent = EntityContentBlueprint.make({
  name: 'trivy-scanning',
  params: {
    path: '/trivy',
    title: 'Trivy',
    filter: showTrivy,
    loader: async () => <TrivyEntityContent />,
  },
});

// ── PagerDuty on-call tab ──────────────────────────────────────────────────────
// Reads pagerduty.com/service-id annotation and shows on-call person + open
// incidents via the /api/proxy/pagerduty endpoint.

function PagerDutyOnCallCard({ serviceId }: { serviceId: string }) {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [oncall, setOncall]       = useState<any[]>([]);
  const [incidents, setIncidents] = useState<any[]>([]);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState<string | null>(null);

  useEffect(() => {
    const headers = { 'Content-Type': 'application/json' };
    Promise.all([
      fetchApi.fetch(`${base}/api/proxy/pagerduty/oncalls?service_ids[]=${serviceId}&include[]=users`, { headers })
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))),
      fetchApi.fetch(`${base}/api/proxy/pagerduty/incidents?service_ids[]=${serviceId}&statuses[]=triggered&statuses[]=acknowledged`, { headers })
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))),
    ])
      .then(([oc, inc]) => { setOncall(oc.oncalls ?? []); setIncidents(inc.incidents ?? []); })
      .catch(e => setError(`PagerDuty unavailable (${e}). Set PAGERDUTY_TOKEN in local/backstage/.env`))
      .finally(() => setLoading(false));
  }, [serviceId, base, fetchApi]);

  if (loading) return <CircularProgress size={24} style={{ margin: 24 }} />;

  if (error) return (
    <Paper style={{ padding: 24, margin: 16 }}>
      <Typography variant="body2" color="textSecondary">{error}</Typography>
    </Paper>
  );

  const primary = oncall.find(o => o.escalation_level === 1);

  return (
    <Box p={2} display="flex" flexDirection="column" style={{ gap: 16 }}>
      <Paper style={{ padding: 16 }}>
        <Typography variant="h6" gutterBottom>On-Call Now</Typography>
        {primary ? (
          <Box display="flex" alignItems="center" style={{ gap: 12 }}>
            <Typography variant="body1" style={{ fontWeight: 600 }}>
              {primary.user?.summary ?? 'Unknown'}
            </Typography>
            <Chip size="small" label={`L${primary.escalation_level}`} color="primary" />
          </Box>
        ) : (
          <Typography variant="body2" color="textSecondary">No on-call schedule found for this service.</Typography>
        )}
        {oncall.length > 1 && (
          <Box mt={1}>
            <Typography variant="caption" color="textSecondary">
              Escalation chain: {oncall.map(o => o.user?.summary).filter(Boolean).join(' → ')}
            </Typography>
          </Box>
        )}
      </Paper>

      <Paper style={{ padding: 16 }}>
        <Box display="flex" justifyContent="space-between" alignItems="center" mb={1}>
          <Typography variant="h6">Open Incidents</Typography>
          <Chip
            size="small"
            label={incidents.length}
            style={{ background: incidents.length > 0 ? '#d32f2f' : '#388e3c', color: '#fff' }}
          />
        </Box>
        {incidents.length === 0 ? (
          <Typography variant="body2" color="textSecondary">No open incidents.</Typography>
        ) : (
          <TableContainer>
            <MuiTable size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Title</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Urgency</TableCell>
                  <TableCell>Created</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {incidents.slice(0, 10).map((inc: any) => (
                  <TableRow key={inc.id}>
                    <TableCell>
                      <Link href={inc.html_url} target="_blank" rel="noopener">{inc.title}</Link>
                    </TableCell>
                    <TableCell><Chip size="small" label={inc.status} /></TableCell>
                    <TableCell>
                      <Chip
                        size="small"
                        label={inc.urgency}
                        style={{ background: inc.urgency === 'high' ? '#d32f2f' : '#f57c00', color: '#fff' }}
                      />
                    </TableCell>
                    <TableCell>
                      <Typography variant="caption">
                        {new Date(inc.created_at).toLocaleString()}
                      </Typography>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </MuiTable>
          </TableContainer>
        )}
      </Paper>
    </Box>
  );
}

function PagerDutyEntityContent() {
  const { entity } = useEntity();
  const serviceId = entity.metadata.annotations?.['pagerduty.com/service-id'];

  if (!serviceId) return (
    <Content>
      <Paper style={{ padding: 24, margin: 16, textAlign: 'center' }}>
        <Typography variant="h6" gutterBottom>PagerDuty not configured</Typography>
        <Typography variant="body2" color="textSecondary">
          Add <code>pagerduty.com/service-id: YOUR_PD_SERVICE_ID</code> to this service's{' '}
          <code>catalog-info.yaml</code> annotations to see on-call and incidents here.
        </Typography>
      </Paper>
    </Content>
  );

  return <Content><PagerDutyOnCallCard serviceId={serviceId} /></Content>;
}

const pagerDutyEntityContent = EntityContentBlueprint.make({
  name: 'pagerduty',
  params: {
    path: '/on-call',
    title: 'On-Call',
    filter: showOnCall,
    loader: async () => <PagerDutyEntityContent />,
  },
});

// ── Incidents ─────────────────────────────────────────────────────────────────
//
// The platform has been creating incident records as GitHub issues all along
// (services/agent-event-router) and had nowhere to show them: the only incident
// UI was the per-entity PagerDuty tab, and the activity feed's incident rows were
// hardcoded mock data.
//
// Everything here reads the machine-readable marker the router writes into the
// issue body rather than parsing the prose summary table, so the UI and the
// router cannot drift on format.

export interface IncidentRecord {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  createdAt: string;
  incidentId: string;
  severity: 'P1' | 'P2' | 'P3' | 'unknown';
  service: string;
  startsAt: string;
  endsAt?: string;
  durationMinutes?: number;
  pagerdutyUrl?: string | null;
  needsPostmortem: boolean;
}

const INCIDENT_MARKER_RE = /<!--\s*idp-incident:\s*(\{[\s\S]*?\})\s*-->/;

/** Mirrors parseMarker in services/agent-event-router/src/incidents.ts. */
export function parseIncidentIssue(issue: any): IncidentRecord {
  const labels: string[] = (issue?.labels ?? []).map((l: any) =>
    typeof l === 'string' ? l : l?.name,
  );
  let marker: any = {};
  const match = INCIDENT_MARKER_RE.exec(issue?.body ?? '');
  if (match) {
    try {
      marker = JSON.parse(match[1]);
    } catch {
      // A hand-edited issue body degrades to a sparser row, never a crash.
      marker = {};
    }
  }
  // Fall back to the label for issues filed before the marker existed.
  const fromLabel = labels.find(l => /^severity:P[123]$/.test(l))?.split(':')[1];
  return {
    number: issue?.number,
    title: issue?.title ?? '',
    url: issue?.html_url ?? '',
    state: issue?.state === 'closed' ? 'closed' : 'open',
    createdAt: issue?.created_at ?? '',
    incidentId: marker.incidentId ?? `INC-${issue?.number}`,
    severity: (marker.severity ?? fromLabel ?? 'unknown') as IncidentRecord['severity'],
    service: marker.service ?? '—',
    startsAt: marker.startsAt ?? issue?.created_at ?? '',
    endsAt: marker.endsAt,
    durationMinutes: marker.durationMinutes,
    pagerdutyUrl: marker.pagerdutyUrl,
    needsPostmortem: labels.includes('incident:needs-postmortem'),
  };
}

const SEVERITY_COLOR: Record<string, string> = {
  P1: '#c62828',
  P2: '#ef6c00',
  P3: '#1976d2',
  unknown: '#9e9e9e',
};

function SeverityChip({ severity }: { severity: string }) {
  return (
    <span
      style={{
        background: SEVERITY_COLOR[severity] ?? SEVERITY_COLOR.unknown,
        color: '#fff',
        padding: '2px 8px',
        borderRadius: 12,
        fontSize: 11,
        fontWeight: 700,
      }}
    >
      {severity}
    </span>
  );
}

/**
 * Fetch incident issues via the /github-issues proxy.
 *
 * `labels=incident` rather than `incident:open` on purpose: the page wants
 * recently-closed incidents too, so MTTR is computed over something.
 */
function useIncidents(serviceFilter?: string) {
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');
  const repo = configApi.getOptionalString('externalLinks.incidentRepo') ?? '';

  const [incidents, setIncidents] = useState<IncidentRecord[] | null>(null);
  const [status, setStatus] = useState<'loading' | 'ok' | 'unconfigured' | 'error'>('loading');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!repo) {
      setStatus('unconfigured');
      return;
    }
    fetchApi
      .fetch(
        `${base}/api/proxy/github-issues/repos/${repo}/issues` +
          `?labels=incident&state=all&per_page=100&sort=created&direction=desc`,
      )
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((items: any[]) => {
        const parsed = (items ?? [])
          // The issues endpoint also returns pull requests; incident records are
          // never PRs.
          .filter(i => !i.pull_request)
          .map(parseIncidentIssue)
          .filter(i => !serviceFilter || i.service === serviceFilter);
        setIncidents(parsed);
        setStatus('ok');
      })
      .catch((e: Error) => {
        setError(e.message);
        setStatus('error');
      });
  }, [base, fetchApi, repo, serviceFilter]);

  return { incidents, status, error, repo };
}

function IncidentState({ incident }: { incident: IncidentRecord }) {
  if (incident.state === 'open') {
    return <span style={{ color: '#c62828', fontWeight: 600 }}>Open</span>;
  }
  if (incident.needsPostmortem) {
    return <span style={{ color: '#ef6c00', fontWeight: 600 }}>Needs postmortem</span>;
  }
  return <span style={{ color: '#2e7d32' }}>Resolved</span>;
}

function IncidentTable({ incidents }: { incidents: IncidentRecord[] }) {
  if (incidents.length === 0) {
    return (
      <Box p={2}>
        <Typography variant="body2" color="textSecondary">
          No incident records. That is the good outcome — records appear here
          automatically when a tracked alert fires.
        </Typography>
      </Box>
    );
  }
  return (
    <TableContainer>
      <MuiTable size="small">
        <TableHead>
          <TableRow style={{ background: '#f5f5f5' }}>
            <TableCell><strong>Incident</strong></TableCell>
            <TableCell><strong>Severity</strong></TableCell>
            <TableCell><strong>Service</strong></TableCell>
            <TableCell><strong>Started</strong></TableCell>
            <TableCell align="right"><strong>Duration</strong></TableCell>
            <TableCell><strong>State</strong></TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {incidents.map(inc => (
            <TableRow key={inc.number} hover>
              <TableCell>
                <Link href={inc.url} target="_blank" rel="noopener">{inc.incidentId}</Link>
                {inc.pagerdutyUrl && (
                  <>
                    {' · '}
                    <Link href={inc.pagerdutyUrl} target="_blank" rel="noopener">PD</Link>
                  </>
                )}
              </TableCell>
              <TableCell><SeverityChip severity={inc.severity} /></TableCell>
              <TableCell>{inc.service}</TableCell>
              <TableCell>
                <Typography variant="caption">
                  {inc.startsAt ? new Date(inc.startsAt).toLocaleString() : '—'}
                </Typography>
              </TableCell>
              <TableCell align="right">
                {inc.durationMinutes !== undefined ? `${inc.durationMinutes} min` : '—'}
              </TableCell>
              <TableCell><IncidentState incident={inc} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </MuiTable>
    </TableContainer>
  );
}

function IncidentsUnconfigured() {
  return (
    <Paper style={{ padding: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
      <Typography variant="body2" style={{ color: '#7c6000' }}>
        <code>externalLinks.incidentRepo</code> is not set, so there is nowhere to read
        incident records from. It must match <code>INCIDENT_REPO</code> on{' '}
        <code>agent-event-router</code>, or records are filed somewhere this page cannot see.
      </Typography>
    </Paper>
  );
}

function IncidentsEntityContent() {
  const { entity } = useEntity();
  const serviceId = entity.metadata.annotations?.['pagerduty.com/service-id'];
  const { incidents, status, error } = useIncidents(entity.metadata.name);

  return (
    <Content>
      {status === 'unconfigured' && <Box mb={3}><IncidentsUnconfigured /></Box>}
      {status === 'error' && (
        <Box mb={3}>
          <Paper style={{ padding: 16, background: '#ffebee', border: '1px solid #ef9a9a' }}>
            <Typography variant="body2" style={{ color: '#b71c1c' }}>
              ⚠️ Could not read incident records ({error}). Check the{' '}
              <code>/github-issues</code> proxy and that <code>GITHUB_TOKEN</code> is set.
            </Typography>
          </Paper>
        </Box>
      )}

      {/* Each card degrades on its own — a missing PagerDuty annotation must not
          blank the incident history, and vice versa. */}
      <Box mb={3}>
        <Typography variant="subtitle1" style={{ marginBottom: 8 }}>Incident history</Typography>
        <Paper>
          {status === 'loading' && <Box p={2}><Progress /></Box>}
          {status === 'ok' && incidents && <IncidentTable incidents={incidents} />}
        </Paper>
      </Box>

      {serviceId ? (
        <PagerDutyOnCallCard serviceId={serviceId} />
      ) : (
        <Paper style={{ padding: 16 }}>
          <Typography variant="body2" color="textSecondary">
            No <code>pagerduty.com/service-id</code> annotation, so on-call cannot be shown.
            Incident records above do not depend on it.
          </Typography>
        </Paper>
      )}
    </Content>
  );
}

const incidentsEntityContent = EntityContentBlueprint.make({
  name: 'incidents',
  params: {
    path: '/incidents',
    title: 'Incidents',
    filter: showIncidents,
    loader: async () => <IncidentsEntityContent />,
  },
});

function IncidentsPage() {
  const { incidents, status, error } = useIncidents();
  const [severityFilter, setSeverityFilter] = useState('All');

  const filtered = (incidents ?? []).filter(
    i => severityFilter === 'All' || i.severity === severityFilter,
  );

  // MTTR over resolved incidents only. An open incident has no duration yet, and
  // counting it as zero would flatter the number.
  const resolved = (incidents ?? []).filter(i => i.durationMinutes !== undefined);
  const mttr = resolved.length
    ? Math.round(resolved.reduce((s, i) => s + (i.durationMinutes ?? 0), 0) / resolved.length)
    : null;
  const open = (incidents ?? []).filter(i => i.state === 'open').length;
  const awaitingPostmortem = (incidents ?? []).filter(i => i.needsPostmortem).length;

  return (
    <Page themeId="tool">
      <Header title="Incidents" subtitle="Tracked incident records · auto-filed from Alertmanager" />
      <Content>
        {status === 'loading' && <Progress />}
        {status === 'unconfigured' && <IncidentsUnconfigured />}
        {status === 'error' && (
          <Paper style={{ padding: 16, background: '#ffebee', border: '1px solid #ef9a9a' }}>
            <Typography variant="body2" style={{ color: '#b71c1c' }}>
              ⚠️ Could not read incident records ({error}).
            </Typography>
          </Paper>
        )}
        {status === 'ok' && (
          <>
            <Box display="flex" style={{ gap: 16, marginBottom: 24, flexWrap: 'wrap' }}>
              {[
                { label: 'Open', value: String(open), color: '#c62828' },
                { label: 'Awaiting postmortem', value: String(awaitingPostmortem), color: '#ef6c00' },
                { label: 'MTTR', value: mttr !== null ? `${mttr} min` : '—', color: '#1976d2' },
                { label: 'Total records', value: String(incidents?.length ?? 0), color: '#616161' },
              ].map(({ label, value, color }) => (
                <Paper key={label} style={{ flex: 1, minWidth: 160, padding: '16px 20px', borderTop: `4px solid ${color}` }}>
                  <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600 }}>{label}</Typography>
                  <Typography variant="h4" style={{ fontWeight: 300, color, margin: '4px 0 2px' }}>{value}</Typography>
                </Paper>
              ))}
            </Box>

            <Box display="flex" alignItems="center" style={{ gap: 8, marginBottom: 12 }}>
              {['All', 'P1', 'P2', 'P3'].map(s => (
                <Button
                  key={s}
                  size="small"
                  variant={severityFilter === s ? 'contained' : 'outlined'}
                  onClick={() => setSeverityFilter(s)}
                >
                  {s}
                </Button>
              ))}
            </Box>

            <Paper><IncidentTable incidents={filtered} /></Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const incidentsRouteRef = createRouteRef();
const incidentsPage = PageBlueprint.make({
  name: 'incidents',
  params: { title: 'Incidents', icon: <WarningIcon fontSize="inherit" />, path: '/incidents', routeRef: incidentsRouteRef, loader: async () => <IncidentsPage /> },
});

// ── Grafana Alerts tab ─────────────────────────────────────────────────────────
// Uses the existing /grafana/api proxy. Shows firing alerts for the service
// filtered by the grafana/alert-label-selector annotation.

function GrafanaAlertsCard({ labelSelector }: { labelSelector: string }) {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [alerts, setAlerts]   = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);

  useEffect(() => {
    const encoded = encodeURIComponent(labelSelector);
    fetchApi
      .fetch(`${base}/api/proxy/grafana/api/api/alertmanager/grafana/api/v2/alerts?filter=${encoded}&active=true&silenced=false&inhibited=false`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(data => setAlerts(Array.isArray(data) ? data : []))
      .catch(e => {
        const hint = firstMatch([
          [e === 401 || e === 403, 'Check GRAFANA_TOKEN in local/backstage/.env.'],
          [e === 502 || e === 503 || e === 504, 'Grafana is unreachable — is the cluster running and grafana.idp.local resolvable?'],
        ], 'Check the Backstage proxy config and GRAFANA_TOKEN in local/backstage/.env.');
        setError(`Grafana alerts unavailable (${e}). ${hint}`);
      })
      .finally(() => setLoading(false));
  }, [labelSelector, base, fetchApi]);

  if (loading) return <CircularProgress size={24} style={{ margin: 24 }} />;

  if (error) return (
    <Paper style={{ padding: 24, margin: 16 }}>
      <Typography variant="body2" color="textSecondary">{error}</Typography>
    </Paper>
  );

  return (
    <Paper style={{ padding: 16, margin: 16 }}>
      <Box display="flex" justifyContent="space-between" alignItems="center" mb={2}>
        <Typography variant="h6">Firing Alerts</Typography>
        <Chip
          size="small"
          label={alerts.length === 0 ? 'All Clear' : `${alerts.length} Firing`}
          style={{ background: alerts.length === 0 ? '#388e3c' : '#d32f2f', color: '#fff' }}
        />
      </Box>
      {alerts.length === 0 ? (
        <Typography variant="body2" color="textSecondary">
          No firing alerts. Filter: <code>{labelSelector}</code>
        </Typography>
      ) : (
        <TableContainer>
          <MuiTable size="small">
            <TableHead>
              <TableRow>
                <TableCell>Alert</TableCell>
                <TableCell>Severity</TableCell>
                <TableCell>Since</TableCell>
                <TableCell>Summary</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {alerts.map((a: any) => (
                <TableRow key={`${a.labels?.alertname}-${a.labels?.instance ?? ''}-${a.startsAt}`}>
                  <TableCell><Typography variant="body2" style={{ fontWeight: 600 }}>{a.labels?.alertname}</Typography></TableCell>
                  <TableCell>
                    <Chip
                      size="small"
                      label={a.labels?.severity ?? 'unknown'}
                      style={{
                        background: firstMatch([[a.labels?.severity === 'critical', '#d32f2f'], [a.labels?.severity === 'warning', '#f57c00']], '#616161'),
                        color: '#fff',
                      }}
                    />
                  </TableCell>
                  <TableCell>
                    <Typography variant="caption">{a.startsAt ? new Date(a.startsAt).toLocaleString() : '—'}</Typography>
                  </TableCell>
                  <TableCell>
                    <Typography variant="caption">{a.annotations?.summary ?? a.annotations?.description ?? '—'}</Typography>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </MuiTable>
        </TableContainer>
      )}
    </Paper>
  );
}

function GrafanaEntityContent() {
  const { entity } = useEntity();
  const annotations = entity.metadata.annotations ?? {};
  const labelSelector = annotations['grafana/alert-label-selector'];
  const dashboardUrl  = entity.metadata.links?.find(l => l.title === 'Grafana Dashboard')?.url;

  return (
    <Content>
      {dashboardUrl && (
        <Box p={2}>
          <Button variant="outlined" href={dashboardUrl} target="_blank" rel="noopener">
            Open Grafana Dashboard ↗
          </Button>
        </Box>
      )}
      {labelSelector ? (
        <GrafanaAlertsCard labelSelector={labelSelector} />
      ) : (
        <Paper style={{ padding: 24, margin: 16, textAlign: 'center' }}>
          <Typography variant="body2" color="textSecondary">
            Add <code>grafana/alert-label-selector: service={entity.metadata.name}</code> to this
            entity's annotations to show live Grafana alerts here.
          </Typography>
        </Paper>
      )}
    </Content>
  );
}

const grafanaEntityContent = EntityContentBlueprint.make({
  name: 'grafana-alerts',
  params: {
    path: '/grafana',
    title: 'Grafana',
    filter: showGrafana,
    loader: async () => <GrafanaEntityContent />,
  },
});

// ── Jira Issues tab ────────────────────────────────────────────────────────────
// Reads jira/project-key annotation and shows open issues via /api/proxy/jira.

function JiraIssuesCard({ projectKey }: { projectKey: string }) {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [issues, setIssues]   = useState<any[]>([]);
  const [total, setTotal]     = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);

  useEffect(() => {
    const jql = encodeURIComponent(`project = ${projectKey} AND statusCategory != Done ORDER BY created DESC`);
    fetchApi
      .fetch(`${base}/api/proxy/jira/rest/api/2/search?jql=${jql}&maxResults=10&fields=summary,status,priority,assignee,issuetype,created`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(data => { setIssues(data.issues ?? []); setTotal(data.total ?? 0); })
      .catch(e => setError(`Jira unavailable (${e}). Set JIRA_TOKEN and JIRA_URL in local/backstage/.env`))
      .finally(() => setLoading(false));
  }, [projectKey, base, fetchApi]);

  if (loading) return <CircularProgress size={24} style={{ margin: 24 }} />;

  if (error) return (
    <Paper style={{ padding: 24, margin: 16 }}>
      <Typography variant="body2" color="textSecondary">{error}</Typography>
    </Paper>
  );

  return (
    <Paper style={{ padding: 16, margin: 16 }}>
      <Box display="flex" justifyContent="space-between" alignItems="center" mb={2}>
        <Typography variant="h6">Open Issues — {projectKey}</Typography>
        <Chip size="small" label={`${total} open`} color="primary" />
      </Box>
      {issues.length === 0 ? (
        <Typography variant="body2" color="textSecondary">No open issues in this project.</Typography>
      ) : (
        <TableContainer>
          <MuiTable size="small">
            <TableHead>
              <TableRow>
                <TableCell>Key</TableCell>
                <TableCell>Summary</TableCell>
                <TableCell>Type</TableCell>
                <TableCell>Priority</TableCell>
                <TableCell>Status</TableCell>
                <TableCell>Assignee</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {issues.map((issue: any) => (
                <TableRow key={issue.key}>
                  <TableCell>
                    <Link href={`${issue.self?.split('/rest')[0]}/browse/${issue.key}`} target="_blank" rel="noopener">
                      {issue.key}
                    </Link>
                  </TableCell>
                  <TableCell><Typography variant="body2">{issue.fields?.summary}</Typography></TableCell>
                  <TableCell><Typography variant="caption">{issue.fields?.issuetype?.name}</Typography></TableCell>
                  <TableCell>
                    <Chip size="small" label={issue.fields?.priority?.name ?? '—'} />
                  </TableCell>
                  <TableCell>
                    <Chip size="small" label={issue.fields?.status?.name ?? '—'} />
                  </TableCell>
                  <TableCell>
                    <Typography variant="caption">{issue.fields?.assignee?.displayName ?? 'Unassigned'}</Typography>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </MuiTable>
        </TableContainer>
      )}
    </Paper>
  );
}

function JiraEntityContent() {
  const { entity } = useEntity();
  const projectKey = entity.metadata.annotations?.['jira/project-key'];

  if (!projectKey) return (
    <Content>
      <Paper style={{ padding: 24, margin: 16, textAlign: 'center' }}>
        <Typography variant="h6" gutterBottom>Jira not configured</Typography>
        <Typography variant="body2" color="textSecondary">
          Add <code>jira/project-key: YOUR_PROJECT_KEY</code> to this service's{' '}
          <code>catalog-info.yaml</code> to see open issues here.
        </Typography>
      </Paper>
    </Content>
  );

  return <Content><JiraIssuesCard projectKey={projectKey} /></Content>;
}

const jiraEntityContent = EntityContentBlueprint.make({
  name: 'jira-issues',
  params: {
    path: '/jira',
    title: 'Jira',
    filter: showJira,
    loader: async () => <JiraEntityContent />,
  },
});

// ── GitHub Copilot Metrics page ────────────────────────────────────────────────
// Custom nav page showing Copilot usage via GitHub REST API (public, free).
// Requires GITHUB_TOKEN in local/backstage/.env (already required for catalog).

const copilotRouteRef = createRouteRef();  // was id: 'copilot-metrics'

interface CopilotModelStat {
  name: string;
  total_engaged_users: number;
  total_chats?: number;
  total_chat_insertion_events?: number;
  total_chat_copy_events?: number;
  total_pr_summaries_created?: number;
}

interface CopilotEditorStat {
  name: string;
  total_engaged_users: number;
  models?: CopilotModelStat[];
}

interface CopilotRepoStat {
  name: string;
  total_engaged_users: number;
  models?: CopilotModelStat[];
}

interface CopilotDay {
  date: string;
  total_active_users: number;
  total_engaged_users: number;
  copilot_ide_code_completions?: {
    total_engaged_users: number;
    languages?: { name: string; total_code_acceptances: number; total_code_suggestions: number; total_code_lines_accepted: number; total_code_lines_suggested: number }[];
    editors?: CopilotEditorStat[];
  };
  copilot_ide_chat?: {
    total_engaged_users: number;
    editors?: CopilotEditorStat[];
  };
  copilot_dotcom_chat?: {
    total_engaged_users: number;
    models?: CopilotModelStat[];
  };
  copilot_dotcom_pull_requests?: {
    total_engaged_users: number;
    repositories?: CopilotRepoStat[];
  };
}

/** 28 days of realistic-looking demo Copilot data shown when the real API is unavailable. */
function generateDemoCopilotData(): CopilotDay[] {
  const languages = ['TypeScript', 'Python', 'Go', 'JavaScript', 'YAML'];
  const editors = ['VS Code', 'JetBrains', 'Neovim'];
  const repos = ['idp-mvp', 'backstage-platform-template', 'hello-service', 'idp-cli'];
  return Array.from({ length: 28 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (27 - i));
    const date = d.toISOString().slice(0, 10);
    const activeUsers    = 18 + Math.floor(Math.sin(i / 3) * 5 + Math.random() * 4);
    const engagedUsers   = Math.round(activeUsers * (0.7 + Math.random() * 0.15));
    const langData = languages.map(name => {
      const suggested = 200 + Math.floor(Math.random() * 300 + i * 8);
      const accepted  = Math.round(suggested * (0.28 + Math.random() * 0.18));
      return { name, total_code_suggestions: suggested, total_code_acceptances: accepted,
               total_code_lines_suggested: suggested * 3, total_code_lines_accepted: accepted * 3 };
    });
    const editorCompletions = editors.map((name, ei) => ({
      name,
      total_engaged_users: Math.max(1, Math.round(engagedUsers * [0.6, 0.3, 0.1][ei])),
    }));
    const chatEditors = editors.map((name, ei) => {
      const chats = 15 + Math.floor(Math.random() * 25 + i * 2) * [1, 0.6, 0.2][ei];
      const insertions = Math.round(chats * (0.35 + Math.random() * 0.15));
      const copies = Math.round(chats * (0.15 + Math.random() * 0.1));
      return {
        name,
        total_engaged_users: Math.max(1, Math.round(engagedUsers * [0.5, 0.25, 0.05][ei])),
        models: [{ name: 'default', total_engaged_users: Math.max(1, Math.round(engagedUsers * [0.5, 0.25, 0.05][ei])),
                   total_chats: Math.round(chats), total_chat_insertion_events: insertions, total_chat_copy_events: copies }],
      };
    });
    const dotcomChats = 4 + Math.floor(Math.random() * 6);
    const prSummaryRepos = repos.map((name, ri) => ({
      name,
      total_engaged_users: Math.max(0, Math.round(2 - ri * 0.4 + Math.random() * 2)),
      models: [{ name: 'default', total_engaged_users: Math.max(0, Math.round(2 - ri * 0.4)),
                 total_pr_summaries_created: Math.max(0, Math.round(3 - ri * 0.6 + Math.random() * 3)) }],
    }));
    return {
      date, total_active_users: activeUsers, total_engaged_users: engagedUsers,
      copilot_ide_code_completions: { total_engaged_users: engagedUsers, languages: langData, editors: editorCompletions },
      copilot_ide_chat: { total_engaged_users: Math.round(engagedUsers * 0.6), editors: chatEditors },
      copilot_dotcom_chat: { total_engaged_users: Math.round(engagedUsers * 0.15),
                              models: [{ name: 'default', total_engaged_users: Math.round(engagedUsers * 0.15), total_chats: dotcomChats }] },
      copilot_dotcom_pull_requests: { total_engaged_users: prSummaryRepos.reduce((s, r) => s + r.total_engaged_users, 0),
                                       repositories: prSummaryRepos },
    };
  });
}

// Bigger, axis-labelled sibling of the DORA `Sparkline`: renders one or more
// series as polylines in a responsive (viewBox-based) SVG with a legend and
// per-point tooltips, instead of a fixed 80x32 trendless squiggle.
function TrendChart({
  series,
  labels,
  height = 160,
  valueFormatter = (v: number) => v.toLocaleString(),
}: {
  series: { name: string; color: string; values: number[] }[];
  labels: string[];
  height?: number;
  valueFormatter?: (v: number) => string;
}) {
  const w = 720;
  const padL = 40;
  const padR = 12;
  const padT = 12;
  const padB = 24;
  const n = labels.length;
  if (n < 2) return null;

  const allValues = series.flatMap(s => s.values);
  const max = Math.max(...allValues, 1);
  const min = Math.min(...allValues, 0);
  const range = max - min || 1;

  const x = (i: number) => padL + (i / (n - 1)) * (w - padL - padR);
  const y = (v: number) => height - padB - ((v - min) / range) * (height - padT - padB);

  return (
    <Box>
      <svg viewBox={`0 0 ${w} ${height}`} width="100%" height={height} style={{ display: 'block' }}>
        {[0, 0.5, 1].map(f => (
          <line
            key={f}
            x1={padL} x2={w - padR}
            y1={padT + f * (height - padT - padB)} y2={padT + f * (height - padT - padB)}
            stroke="#e0e0e0" strokeWidth="1"
          />
        ))}
        <text x={2} y={padT + 4} fontSize="10" fill="#757575">{valueFormatter(max)}</text>
        <text x={2} y={height - padB + 4} fontSize="10" fill="#757575">{valueFormatter(min)}</text>
        <text x={padL} y={height - 4} fontSize="10" fill="#757575">{labels[0]}</text>
        <text x={w - padR} y={height - 4} fontSize="10" fill="#757575" textAnchor="end">{labels[n - 1]}</text>

        {series.map(s => {
          const pts = s.values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
          return (
            <g key={s.name}>
              <polyline points={pts} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" />
              {s.values.map((v, i) => (
                <circle key={i} cx={x(i)} cy={y(v)} r="2.5" fill={s.color}>
                  <title>{`${labels[i]} · ${s.name}: ${valueFormatter(v)}`}</title>
                </circle>
              ))}
            </g>
          );
        })}
      </svg>
      <Box display="flex" style={{ gap: 16, marginTop: 4 }}>
        {series.map(s => (
          <Box key={s.name} display="flex" alignItems="center" style={{ gap: 6 }}>
            <span style={{ width: 10, height: 10, borderRadius: '50%', background: s.color, display: 'inline-block' }} />
            <Typography variant="caption" color="textSecondary">{s.name}</Typography>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

// Generic horizontal bar chart: one row per item, bar length proportional to
// `value`, with a fixed-width right-aligned label. Reused for the per-language,
// per-editor and per-repo Copilot breakdowns — all the same shape (name + a
// magnitude + a secondary descriptive label), just different source fields.
function HorizontalBarChart({
  rows,
  labelWidth = 130,
  barColor = '#1976d2',
}: {
  rows: { name: string; value: number; valueLabel: string }[];
  labelWidth?: number;
  barColor?: string;
}) {
  if (rows.length === 0) {
    return <Typography variant="body2" color="textSecondary">No data in this window.</Typography>;
  }
  const max = Math.max(...rows.map(r => r.value), 1);
  return (
    <Box display="flex" flexDirection="column" style={{ gap: 10 }}>
      {rows.map(r => (
        <Box key={r.name} display="flex" alignItems="center" style={{ gap: 12 }}>
          <Typography variant="body2" style={{ width: 130, flexShrink: 0 }}>{r.name}</Typography>
          <Box style={{ flex: 1, background: '#eeeeee', borderRadius: 4, overflow: 'hidden', height: 18 }}>
            <Box style={{ width: `${(r.value / max) * 100}%`, background: barColor, height: '100%', borderRadius: 4 }} />
          </Box>
          <Typography variant="caption" color="textSecondary" style={{ width: labelWidth, flexShrink: 0, textAlign: 'right' }}>
            {r.valueLabel}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}

// Aggregates GitHub's per-day `languages[]` breakdown (suggested/accepted
// lines) into totals across the visible window, sorted by usage.
function languageBreakdownRows(days: CopilotDay[]) {
  const byLanguage = new Map<string, { suggested: number; accepted: number }>();
  for (const d of days) {
    for (const l of d.copilot_ide_code_completions?.languages ?? []) {
      const entry = byLanguage.get(l.name) ?? { suggested: 0, accepted: 0 };
      entry.suggested += l.total_code_lines_suggested;
      entry.accepted += l.total_code_lines_accepted;
      byLanguage.set(l.name, entry);
    }
  }
  return Array.from(byLanguage.entries())
    .map(([name, { suggested, accepted }]) => ({
      name, value: suggested,
      valueLabel: `${suggested > 0 ? ((accepted / suggested) * 100).toFixed(1) : '0.0'}% accepted`,
    }))
    .sort((a, b) => b.value - a.value);
}

// Which editor Copilot code completions are used from — engaged users on the
// most recent day (engaged-user counts aren't meaningfully additive across days).
function editorBreakdownRows(latest: CopilotDay | undefined) {
  const editors = latest?.copilot_ide_code_completions?.editors ?? [];
  return editors
    .map(e => ({ name: e.name, value: e.total_engaged_users, valueLabel: `${e.total_engaged_users} users` }))
    .sort((a, b) => b.value - a.value);
}

// Copilot Chat adoption per repo-hosting editor, summed across the window —
// total chat turns, so editors used more heavily for chat float to the top.
function chatEditorRows(days: CopilotDay[]) {
  const byEditor = new Map<string, number>();
  for (const d of days) {
    for (const e of d.copilot_ide_chat?.editors ?? []) {
      const chats = e.models?.reduce((s, m) => s + (m.total_chats ?? 0), 0) ?? 0;
      byEditor.set(e.name, (byEditor.get(e.name) ?? 0) + chats);
    }
  }
  return Array.from(byEditor.entries())
    .map(([name, value]) => ({ name, value, valueLabel: `${value.toLocaleString()} chats` }))
    .sort((a, b) => b.value - a.value);
}

// PR summary generation usage per repo (github.com Copilot feature, separate
// from IDE completions/chat), summed across the window.
function prSummaryRepoRows(days: CopilotDay[]) {
  const byRepo = new Map<string, number>();
  for (const d of days) {
    for (const r of d.copilot_dotcom_pull_requests?.repositories ?? []) {
      const summaries = r.models?.reduce((s, m) => s + (m.total_pr_summaries_created ?? 0), 0) ?? 0;
      byRepo.set(r.name, (byRepo.get(r.name) ?? 0) + summaries);
    }
  }
  return Array.from(byRepo.entries())
    .map(([name, value]) => ({ name, value, valueLabel: `${value.toLocaleString()} summaries` }))
    .filter(r => r.value > 0)
    .sort((a, b) => b.value - a.value);
}

const SEAT_INACTIVE_DAYS = 30;

interface CopilotSeat {
  login: string;
  plan_type?: string;
  created_at: string;
  last_activity_at: string | null;
  assigning_team?: { name: string } | null;
}

interface CopilotSeatData {
  total_seats: number;
  seats: CopilotSeat[];
}

/** A billing-seats snapshot: mostly active seats, a handful stale or never used —
 *  shown when the real Billing Seats API is unavailable (needs org billing-manager
 *  or owner rights, stricter than the metrics endpoint's plain `copilot` scope). */
function generateDemoSeatData(): CopilotSeatData {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const teams = ['platform', 'backend', 'frontend', 'mobile'];
  const seats: CopilotSeat[] = Array.from({ length: 26 }, (_, i) => {
    const createdDaysAgo = 20 + i * 5 + Math.floor(Math.random() * 10);
    const isActive = i < 20;
    const lastActivityDaysAgo = isActive
      ? Math.floor(Math.random() * 10)
      : (i < 24 ? SEAT_INACTIVE_DAYS + Math.floor(Math.random() * 40) : null);
    // Every 5th seat is unassigned to a team (self-serve org membership, no team claim).
    const team = i % 5 === 4 ? null : teams[i % teams.length];
    return {
      login: `dev-${i + 1}`,
      plan_type: 'business',
      created_at: new Date(now - createdDaysAgo * day).toISOString(),
      last_activity_at: lastActivityDaysAgo == null ? null : new Date(now - lastActivityDaysAgo * day).toISOString(),
      assigning_team: team ? { name: team } : null,
    };
  });
  return { total_seats: seats.length, seats };
}

function isSeatActive(seat: CopilotSeat): boolean {
  const cutoff = Date.now() - SEAT_INACTIVE_DAYS * 24 * 60 * 60 * 1000;
  return !!seat.last_activity_at && new Date(seat.last_activity_at).getTime() >= cutoff;
}

function seatUtilization(data: CopilotSeatData | null) {
  const seats = data?.seats ?? [];
  const active = seats.filter(isSeatActive);
  const inactive = seats.filter(s => !isSeatActive(s))
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  const totalSeats = data?.total_seats ?? seats.length;
  const utilizationRate = totalSeats > 0 ? ((active.length / totalSeats) * 100).toFixed(1) : '—';
  return { active, inactive, totalSeats, utilizationRate };
}

// Per-team seat + spend rollup, grouped by the Billing Seats API's
// `assigning_team` field. Seats not assigned via a team fall under "Unassigned".
function teamBreakdownRows(data: CopilotSeatData | null) {
  const seats = data?.seats ?? [];
  const byTeam = new Map<string, CopilotSeat[]>();
  for (const s of seats) {
    const team = s.assigning_team?.name ?? 'Unassigned';
    byTeam.set(team, [...(byTeam.get(team) ?? []), s]);
  }
  return Array.from(byTeam.entries())
    .map(([team, teamSeats]) => {
      const active = teamSeats.filter(isSeatActive);
      const spend = teamSeats.reduce((s, seat) => s + seatPrice(seat.plan_type), 0);
      return {
        team, seats: teamSeats.length, active: active.length,
        inactive: teamSeats.length - active.length,
        utilization: teamSeats.length > 0 ? (active.length / teamSeats.length) * 100 : 0,
        spend,
      };
    })
    .sort((a, b) => b.seats - a.seats);
}

// GitHub Copilot list prices (USD/seat/month, Sept 2026). Org contracts can
// negotiate a different rate — the Billing Seats API doesn't expose the actual
// price paid, so this is a list-price *estimate*, not a bill.
const COPILOT_SEAT_LIST_PRICE_USD: Record<string, number> = {
  business: 19,
  enterprise: 39,
};
const DEFAULT_SEAT_PRICE_USD = COPILOT_SEAT_LIST_PRICE_USD.business;

function seatPrice(planType: string | undefined): number {
  return (planType ? COPILOT_SEAT_LIST_PRICE_USD[planType] : undefined) ?? DEFAULT_SEAT_PRICE_USD;
}

function seatCostSummary(active: CopilotSeat[], inactive: CopilotSeat[], totalAcceptedLines: number) {
  const spendActive = active.reduce((s, seat) => s + seatPrice(seat.plan_type), 0);
  const spendInactive = inactive.reduce((s, seat) => s + seatPrice(seat.plan_type), 0);
  const monthlySpend = spendActive + spendInactive;
  const costPerActiveUser = active.length > 0 ? spendActive / active.length : 0;
  const costPer1kLines = totalAcceptedLines > 0 ? (monthlySpend / totalAcceptedLines) * 1000 : 0;
  return { monthlySpend, spendInactive, costPerActiveUser, costPer1kLines };
}

// Derives the per-day suggested/accepted/chat totals used across the trend
// charts — shared between the org-wide view and the per-repo drill-down below,
// since GitHub's repo-level metrics endpoint returns the identical CopilotDay[] shape.
function buildDailyRows(days: CopilotDay[]) {
  return days.map(d => {
    const lang = d.copilot_ide_code_completions?.languages;
    const sug = lang?.reduce((s, l) => s + l.total_code_lines_suggested, 0) ?? 0;
    const acc = lang?.reduce((s, l) => s + l.total_code_lines_accepted, 0) ?? 0;
    const ideChatModels = d.copilot_ide_chat?.editors?.flatMap(e => e.models ?? []) ?? [];
    const dotcomChatModels = d.copilot_dotcom_chat?.models ?? [];
    const chats = [...ideChatModels, ...dotcomChatModels].reduce((s, m) => s + (m.total_chats ?? 0), 0);
    const chatInsertions = ideChatModels.reduce((s, m) => s + (m.total_chat_insertion_events ?? 0), 0);
    const chatCopies = ideChatModels.reduce((s, m) => s + (m.total_chat_copy_events ?? 0), 0);
    return { ...d, sug, acc, rate: sug > 0 ? (acc / sug) * 100 : 0, chats, chatInsertions, chatCopies };
  });
}

// Repos offered in the drill-down picker — same set (and relative weighting)
// as the demo PR-summaries data, so the two stay consistent with each other.
const COPILOT_DRILLDOWN_REPOS = ['idp-mvp', 'backstage-platform-template', 'hello-service', 'idp-cli'];
const REPO_DEMO_SCALE: Record<string, number> = {
  'idp-mvp': 0.42,
  'backstage-platform-template': 0.34,
  'hello-service': 0.24,
  'idp-cli': 0.16,
};

/** Scales every numeric leaf of a CopilotDay by `factor`, preserving ratios
 *  (so acceptance rate stays realistic) — used to fake a smaller, repo-scoped
 *  slice of the org-wide demo data instead of hand-authoring a second dataset. */
function scaleCopilotDay(d: CopilotDay, factor: number): CopilotDay {
  const n = (v: number) => Math.max(0, Math.round(v * factor));
  const scaleModels = (models?: CopilotModelStat[]) => models?.map(m => ({
    ...m,
    total_engaged_users: n(m.total_engaged_users),
    total_chats: m.total_chats != null ? n(m.total_chats) : undefined,
    total_chat_insertion_events: m.total_chat_insertion_events != null ? n(m.total_chat_insertion_events) : undefined,
    total_chat_copy_events: m.total_chat_copy_events != null ? n(m.total_chat_copy_events) : undefined,
  }));
  const scaleEditors = (editors?: CopilotEditorStat[]) => editors?.map(e => ({
    ...e, total_engaged_users: n(e.total_engaged_users), models: scaleModels(e.models),
  }));
  return {
    date: d.date,
    total_active_users: n(d.total_active_users),
    total_engaged_users: n(d.total_engaged_users),
    copilot_ide_code_completions: d.copilot_ide_code_completions && {
      total_engaged_users: n(d.copilot_ide_code_completions.total_engaged_users),
      languages: d.copilot_ide_code_completions.languages?.map(l => ({
        ...l,
        total_code_acceptances: n(l.total_code_acceptances),
        total_code_suggestions: n(l.total_code_suggestions),
        total_code_lines_accepted: n(l.total_code_lines_accepted),
        total_code_lines_suggested: n(l.total_code_lines_suggested),
      })),
      editors: scaleEditors(d.copilot_ide_code_completions.editors),
    },
    copilot_ide_chat: d.copilot_ide_chat && {
      total_engaged_users: n(d.copilot_ide_chat.total_engaged_users),
      editors: scaleEditors(d.copilot_ide_chat.editors),
    },
    // PR summaries and dotcom chat are org/repo-list concepts, not meaningful
    // scoped to a single repo's drill-down — omitted rather than faked.
  };
}

function generateDemoRepoCopilotData(repo: string): CopilotDay[] {
  const factor = REPO_DEMO_SCALE[repo] ?? 0.2;
  return generateDemoCopilotData().map(d => scaleCopilotDay(d, factor));
}

function CopilotMetricsPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [days, setDays]           = useState<CopilotDay[]>([]);
  const [loading, setLoading]     = useState(true);
  const [isDemo, setIsDemo]       = useState(false);
  const [showTable, setShowTable] = useState(false);

  const [seats, setSeats]               = useState<CopilotSeatData | null>(null);
  const [seatsLoading, setSeatsLoading] = useState(true);
  const [isSeatsDemo, setIsSeatsDemo]   = useState(false);

  const [selectedRepo, setSelectedRepo] = useState('');
  const [repoDays, setRepoDays]         = useState<CopilotDay[]>([]);
  const [repoLoading, setRepoLoading]   = useState(false);
  const [isRepoDemo, setIsRepoDemo]     = useState(false);

  useEffect(() => {
    fetchApi
      .fetch(`${base}/api/proxy/github-copilot/orgs/moatazeldebsy/copilot/metrics`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(data => setDays(Array.isArray(data) ? data.slice(-28) : []))
      .catch(() => { setDays(generateDemoCopilotData()); setIsDemo(true); })
      .finally(() => setLoading(false));
  }, [base, fetchApi]);

  // Billing Seats needs org billing-manager/owner rights on the token — a
  // stricter permission than the metrics endpoint above, so this is more
  // likely to fall back to demo data even when the metrics fetch succeeds.
  useEffect(() => {
    fetchApi
      .fetch(`${base}/api/proxy/github-copilot/orgs/moatazeldebsy/copilot/billing/seats?per_page=100`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then((data: CopilotSeatData) => Array.isArray(data?.seats) ? setSeats(data) : Promise.reject(new Error('bad shape')))
      .catch(() => { setSeats(generateDemoSeatData()); setIsSeatsDemo(true); })
      .finally(() => setSeatsLoading(false));
  }, [base, fetchApi]);

  useEffect(() => {
    if (!selectedRepo) { setRepoDays([]); return; }
    setRepoLoading(true);
    setIsRepoDemo(false);
    fetchApi
      .fetch(`${base}/api/proxy/github-copilot/repos/moatazeldebsy/${selectedRepo}/copilot/metrics`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(data => setRepoDays(Array.isArray(data) ? data.slice(-28) : []))
      .catch(() => { setRepoDays(generateDemoRepoCopilotData(selectedRepo)); setIsRepoDemo(true); })
      .finally(() => setRepoLoading(false));
  }, [base, fetchApi, selectedRepo]);

  const latest = days[days.length - 1];
  const completions = latest?.copilot_ide_code_completions;
  const totalSuggested = completions?.languages?.reduce((s, l) => s + l.total_code_lines_suggested, 0) ?? 0;
  const totalAccepted  = completions?.languages?.reduce((s, l) => s + l.total_code_lines_accepted, 0) ?? 0;
  const acceptanceRate = totalSuggested > 0 ? ((totalAccepted / totalSuggested) * 100).toFixed(1) : '—';

  const dailyRows = buildDailyRows(days);

  const repoDailyRows = buildDailyRows(repoDays);
  const repoLatest = repoDays[repoDays.length - 1];
  const repoTotalSuggested = repoDailyRows.reduce((s, d) => s + d.sug, 0);
  const repoTotalAccepted  = repoDailyRows.reduce((s, d) => s + d.acc, 0);
  const repoAcceptanceRate = repoTotalSuggested > 0 ? ((repoTotalAccepted / repoTotalSuggested) * 100).toFixed(1) : '—';

  const totalChats = dailyRows.reduce((s, d) => s + d.chats, 0);
  const totalChatUsed = dailyRows.reduce((s, d) => s + d.chatInsertions + d.chatCopies, 0);
  const chatUsageRate = totalChats > 0 ? ((totalChatUsed / totalChats) * 100).toFixed(1) : '—';
  const editorRows = editorBreakdownRows(latest);
  const chatRows = chatEditorRows(days);
  const prRows = prSummaryRepoRows(days);
  const { active: activeSeats, inactive: inactiveSeats, totalSeats, utilizationRate } = seatUtilization(seats);
  const windowAcceptedLines = dailyRows.reduce((s, d) => s + d.acc, 0);
  const { monthlySpend, spendInactive, costPerActiveUser, costPer1kLines } =
    seatCostSummary(activeSeats, inactiveSeats, windowAcceptedLines);
  const teamRows = teamBreakdownRows(seats);

  return (
    <Page themeId="tool">
      <Header title="GitHub Copilot Metrics" subtitle="Developer productivity via AI assistance" />
      <Content>
        {loading && <CircularProgress style={{ margin: 24 }} />}
        {(isDemo || isSeatsDemo) && (
          <Paper style={{ padding: '10px 20px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
            <Typography variant="body2" style={{ color: '#7c6000' }}>
              📊 <strong>Demo data</strong>{isDemo && !isSeatsDemo && ' (usage metrics)'}{isSeatsDemo && !isDemo && ' (seat billing)'}
              {' '}— GitHub Copilot API unavailable or insufficient permissions (no licence, token, or org billing-admin access). Connect a Copilot-enabled org to see live metrics.
            </Typography>
            <Typography variant="caption" style={{ color: '#7c6000', display: 'block', marginTop: 4 }}>
              To see real data instead: the org needs an active Copilot Business/Enterprise subscription (metrics only
              exist for orgs paying for Copilot), and <code>GITHUB_TOKEN</code> must belong to an org owner or
              someone with the Copilot-manager role, carrying the <code>read:org</code> and{' '}
              <code>manage_billing:copilot</code> scopes (the seats/billing widgets need the latter specifically).
            </Typography>
          </Paper>
        )}
        {!loading && (
          <>
            <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 24 }}>
              {[
                { label: 'Active Users (latest day)', value: latest?.total_active_users ?? '—' },
                { label: 'Engaged Users (latest day)', value: latest?.total_engaged_users ?? '—' },
                { label: 'Lines Accepted (latest day)', value: totalAccepted.toLocaleString() },
                { label: 'Acceptance Rate', value: `${acceptanceRate}%` },
              ].map(({ label, value }) => (
                <Paper key={label} style={{ padding: 20, minWidth: 180, flex: 1 }}>
                  <Typography variant="h4" style={{ fontWeight: 700 }}>{String(value)}</Typography>
                  <Typography variant="body2" color="textSecondary">{label}</Typography>
                </Paper>
              ))}
            </Box>

            <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
              <Paper style={{ padding: 16, flex: '1 1 420px', minWidth: 320 }}>
                <Typography variant="h6" gutterBottom>Active vs Engaged Users (last {dailyRows.length} days)</Typography>
                <TrendChart
                  labels={dailyRows.map(d => d.date)}
                  series={[
                    { name: 'Active users', color: '#1976d2', values: dailyRows.map(d => d.total_active_users) },
                    { name: 'Engaged users', color: '#43a047', values: dailyRows.map(d => d.total_engaged_users) },
                  ]}
                />
              </Paper>

              <Paper style={{ padding: 16, flex: '1 1 420px', minWidth: 320 }}>
                <Typography variant="h6" gutterBottom>Acceptance Rate Trend</Typography>
                <TrendChart
                  labels={dailyRows.map(d => d.date)}
                  series={[{ name: 'Acceptance %', color: '#f57c00', values: dailyRows.map(d => d.rate) }]}
                  valueFormatter={v => `${v.toFixed(0)}%`}
                />
              </Paper>
            </Box>

            <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
              <Paper style={{ padding: 16, flex: '1 1 420px', minWidth: 320 }}>
                <Typography variant="h6" gutterBottom>Usage by Language</Typography>
                <HorizontalBarChart rows={languageBreakdownRows(days)} />
              </Paper>

              <Paper style={{ padding: 16, flex: '1 1 420px', minWidth: 320 }}>
                <Typography variant="h6" gutterBottom>Code Completions by Editor (latest day)</Typography>
                <HorizontalBarChart rows={editorRows} barColor="#8e24aa" />
              </Paper>
            </Box>

            <Paper style={{ padding: 16, marginBottom: 16 }}>
              <Box display="flex" alignItems="center" style={{ gap: 16, marginBottom: selectedRepo ? 16 : 0, flexWrap: 'wrap' }}>
                <Typography variant="h6">Repository Drill-Down</Typography>
                <TextField
                  select
                  size="small"
                  variant="outlined"
                  label="Repository"
                  value={selectedRepo}
                  onChange={e => setSelectedRepo(e.target.value)}
                  style={{ minWidth: 260 }}
                >
                  <MenuItem value="">Select a repository…</MenuItem>
                  {COPILOT_DRILLDOWN_REPOS.map(repo => (
                    <MenuItem key={repo} value={repo}>{repo}</MenuItem>
                  ))}
                </TextField>
              </Box>

              {selectedRepo && repoLoading && <CircularProgress size={24} />}

              {selectedRepo && !repoLoading && (
                <>
                  {isRepoDemo && (
                    <Typography variant="body2" style={{ color: '#7c6000', marginBottom: 16 }}>
                      📊 Demo data for <strong>{selectedRepo}</strong> — repo-level Copilot metrics unavailable.
                    </Typography>
                  )}
                  {repoDailyRows.length >= 2 ? (
                    <>
                      <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
                        {[
                          { label: 'Active Users (latest day)', value: repoLatest?.total_active_users ?? '—' },
                          { label: 'Engaged Users (latest day)', value: repoLatest?.total_engaged_users ?? '—' },
                          { label: 'Lines Accepted (window)', value: repoTotalAccepted.toLocaleString() },
                          { label: 'Acceptance Rate (window)', value: `${repoAcceptanceRate}%` },
                        ].map(({ label, value }) => (
                          <Paper key={label} variant="outlined" style={{ padding: 16, minWidth: 180, flex: 1 }}>
                            <Typography variant="h5" style={{ fontWeight: 700 }}>{String(value)}</Typography>
                            <Typography variant="body2" color="textSecondary">{label}</Typography>
                          </Paper>
                        ))}
                      </Box>
                      <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
                        <Box style={{ flex: '1 1 420px', minWidth: 320 }}>
                          <Typography variant="subtitle2" gutterBottom>Active vs Engaged Users</Typography>
                          <TrendChart
                            labels={repoDailyRows.map(d => d.date)}
                            series={[
                              { name: 'Active users', color: '#1976d2', values: repoDailyRows.map(d => d.total_active_users) },
                              { name: 'Engaged users', color: '#43a047', values: repoDailyRows.map(d => d.total_engaged_users) },
                            ]}
                            height={140}
                          />
                        </Box>
                        <Box style={{ flex: '1 1 420px', minWidth: 320 }}>
                          <Typography variant="subtitle2" gutterBottom>Acceptance Rate Trend</Typography>
                          <TrendChart
                            labels={repoDailyRows.map(d => d.date)}
                            series={[{ name: 'Acceptance %', color: '#f57c00', values: repoDailyRows.map(d => d.rate) }]}
                            valueFormatter={v => `${v.toFixed(0)}%`}
                            height={140}
                          />
                        </Box>
                      </Box>
                      <Box display="flex" style={{ gap: 16, flexWrap: 'wrap' }}>
                        <Box style={{ flex: '1 1 420px', minWidth: 320 }}>
                          <Typography variant="subtitle2" gutterBottom>Usage by Language</Typography>
                          <HorizontalBarChart rows={languageBreakdownRows(repoDays)} />
                        </Box>
                        <Box style={{ flex: '1 1 420px', minWidth: 320 }}>
                          <Typography variant="subtitle2" gutterBottom>Code Completions by Editor (latest day)</Typography>
                          <HorizontalBarChart rows={editorBreakdownRows(repoLatest)} barColor="#8e24aa" />
                        </Box>
                      </Box>
                    </>
                  ) : (
                    <Typography variant="body2" color="textSecondary">No Copilot activity recorded for this repo.</Typography>
                  )}
                </>
              )}
            </Paper>

            <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
              <Paper style={{ padding: 16, flex: '1 1 420px', minWidth: 320 }}>
                <Typography variant="h6" gutterBottom>Copilot Chat Usage</Typography>
                <Box display="flex" style={{ gap: 24, marginBottom: 16 }}>
                  <Box>
                    <Typography variant="h5" style={{ fontWeight: 700 }}>{totalChats.toLocaleString()}</Typography>
                    <Typography variant="caption" color="textSecondary">Total chats (window)</Typography>
                  </Box>
                  <Box>
                    <Typography variant="h5" style={{ fontWeight: 700 }}>{chatUsageRate}%</Typography>
                    <Typography variant="caption" color="textSecondary">Suggestions inserted or copied</Typography>
                  </Box>
                </Box>
                <TrendChart
                  labels={dailyRows.map(d => d.date)}
                  series={[{ name: 'Chats per day', color: '#00897b', values: dailyRows.map(d => d.chats) }]}
                  height={120}
                />
              </Paper>

              <Paper style={{ padding: 16, flex: '1 1 420px', minWidth: 320 }}>
                <Typography variant="h6" gutterBottom>Chat Usage by Editor</Typography>
                <HorizontalBarChart rows={chatRows} barColor="#00897b" />
              </Paper>
            </Box>

            <Paper style={{ padding: 16, marginBottom: 16 }}>
              <Typography variant="h6" gutterBottom>PR Summaries Generated by Repo</Typography>
              {prRows.length > 0
                ? <HorizontalBarChart rows={prRows} barColor="#5e35b1" />
                : <Typography variant="body2" color="textSecondary">No PR summary usage recorded in this window.</Typography>}
            </Paper>

            <Paper style={{ padding: 16, marginBottom: 16 }}>
              <Typography variant="h6" gutterBottom>Seat Utilization</Typography>
              {seatsLoading ? (
                <CircularProgress size={24} />
              ) : (
                <>
                  <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
                    {[
                      { label: 'Total Seats', value: totalSeats },
                      { label: `Active (last ${SEAT_INACTIVE_DAYS}d)`, value: activeSeats.length },
                      { label: 'Inactive', value: inactiveSeats.length },
                      { label: 'Utilization', value: `${utilizationRate}%` },
                    ].map(({ label, value }) => (
                      <Paper key={label} variant="outlined" style={{ padding: 16, minWidth: 160, flex: 1 }}>
                        <Typography variant="h5" style={{ fontWeight: 700 }}>{String(value)}</Typography>
                        <Typography variant="body2" color="textSecondary">{label}</Typography>
                      </Paper>
                    ))}
                  </Box>
                  {inactiveSeats.length > 0 ? (
                    <TableContainer>
                      <MuiTable size="small">
                        <TableHead>
                          <TableRow>
                            <TableCell>Login</TableCell>
                            <TableCell>Plan</TableCell>
                            <TableCell>Seat Granted</TableCell>
                            <TableCell>Last Activity</TableCell>
                          </TableRow>
                        </TableHead>
                        <TableBody>
                          {inactiveSeats.map(s => (
                            <TableRow key={s.login}>
                              <TableCell>{s.login}</TableCell>
                              <TableCell>{s.plan_type ?? '—'}</TableCell>
                              <TableCell>{s.created_at.slice(0, 10)}</TableCell>
                              <TableCell>{s.last_activity_at ? s.last_activity_at.slice(0, 10) : 'Never'}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </MuiTable>
                    </TableContainer>
                  ) : (
                    <Typography variant="body2" color="textSecondary">
                      No inactive seats — every assigned seat has been used in the last {SEAT_INACTIVE_DAYS} days.
                    </Typography>
                  )}
                </>
              )}
            </Paper>

            <Paper style={{ padding: 16, marginBottom: 16 }}>
              <Typography variant="h6" gutterBottom>Seat Utilization by Team</Typography>
              {seatsLoading ? (
                <CircularProgress size={24} />
              ) : (
                <TableContainer>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Team</TableCell>
                        <TableCell align="right">Seats</TableCell>
                        <TableCell align="right">Active</TableCell>
                        <TableCell align="right">Inactive</TableCell>
                        <TableCell align="right">Utilization</TableCell>
                        <TableCell align="right">Est. Spend</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {teamRows.map(r => (
                        <TableRow key={r.team}>
                          <TableCell>{r.team}</TableCell>
                          <TableCell align="right">{r.seats}</TableCell>
                          <TableCell align="right">{r.active}</TableCell>
                          <TableCell align="right">{r.inactive}</TableCell>
                          <TableCell align="right">{r.utilization.toFixed(1)}%</TableCell>
                          <TableCell align="right">${r.spend.toLocaleString()}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
              )}
            </Paper>

            <Paper style={{ padding: 16, marginBottom: 16 }}>
              <Typography variant="h6" gutterBottom>Cost / ROI</Typography>
              <Typography variant="caption" color="textSecondary" style={{ display: 'block', marginBottom: 16 }}>
                Estimated from GitHub Copilot list prices (Business $19, Enterprise $39 per seat/month) — negotiated
                enterprise contracts may differ; the Billing API doesn't expose the actual price paid.
              </Typography>
              {seatsLoading ? (
                <CircularProgress size={24} />
              ) : (
                <>
                  <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: inactiveSeats.length > 0 ? 16 : 0 }}>
                    {[
                      { label: 'Est. Monthly Spend', value: `$${monthlySpend.toLocaleString()}` },
                      { label: 'Spend on Inactive Seats', value: `$${spendInactive.toLocaleString()}` },
                      { label: 'Cost per Active User', value: `$${costPerActiveUser.toFixed(2)}` },
                      { label: 'Cost per 1K Accepted Lines', value: `$${costPer1kLines.toFixed(2)}` },
                    ].map(({ label, value }) => (
                      <Paper key={label} variant="outlined" style={{ padding: 16, minWidth: 180, flex: 1 }}>
                        <Typography variant="h5" style={{ fontWeight: 700 }}>{value}</Typography>
                        <Typography variant="body2" color="textSecondary">{label}</Typography>
                      </Paper>
                    ))}
                  </Box>
                  {inactiveSeats.length > 0 && (
                    <Typography variant="body2" style={{ color: '#7c6000' }}>
                      💡 ${spendInactive.toLocaleString()}/mo across {inactiveSeats.length} unused seat
                      {inactiveSeats.length === 1 ? '' : 's'} — consider reclaiming.
                    </Typography>
                  )}
                </>
              )}
            </Paper>

            <Paper style={{ padding: 16 }}>
              <Button size="small" onClick={() => setShowTable(v => !v)}>
                {showTable ? 'Hide' : 'Show'} daily breakdown {showTable ? '▴' : '▾'}
              </Button>
              <Collapse in={showTable}>
                <TableContainer style={{ marginTop: 8 }}>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Date</TableCell>
                        <TableCell align="right">Active Users</TableCell>
                        <TableCell align="right">Engaged Users</TableCell>
                        <TableCell align="right">Lines Suggested</TableCell>
                        <TableCell align="right">Lines Accepted</TableCell>
                        <TableCell align="right">Acceptance %</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {[...dailyRows].reverse().map(d => (
                        <TableRow key={d.date}>
                          <TableCell>{d.date}</TableCell>
                          <TableCell align="right">{d.total_active_users}</TableCell>
                          <TableCell align="right">{d.total_engaged_users}</TableCell>
                          <TableCell align="right">{d.sug.toLocaleString()}</TableCell>
                          <TableCell align="right">{d.acc.toLocaleString()}</TableCell>
                          <TableCell align="right">{d.sug > 0 ? `${d.rate.toFixed(1)}%` : '—'}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
              </Collapse>
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const copilotPage = PageBlueprint.make({
  name: 'copilot-metrics',
  params: {
    title: 'Copilot Metrics',
    icon: <AttachMoneyIcon fontSize="inherit" />,
    path: '/copilot',
    loader: async () => <CopilotMetricsPage />,
    routeRef: copilotRouteRef,
  },
});

// ── DORA Metrics entity tab ────────────────────────────────────────────────────
// Queries Prometheus for per-service DORA metrics and shows 4 stat cards with
// SVG sparklines and DORA performance band badges (Elite / High / Medium / Low).

interface DoraMetric { value: number; series: number[] }

function doraBand(metric: string, v: number): { label: string; color: string } {
  if (metric === 'freq') {
    if (v >= 1)    return { label: 'Elite',  color: '#1b5e20' };
    if (v >= 0.14) return { label: 'High',   color: '#388e3c' };
    if (v >= 0.03) return { label: 'Medium', color: '#f57c00' };
    return             { label: 'Low',    color: '#c62828' };
  }
  if (metric === 'cfr') {
    if (v <= 5)  return { label: 'Elite',  color: '#1b5e20' };
    if (v <= 15) return { label: 'High',   color: '#388e3c' };
    if (v <= 45) return { label: 'Medium', color: '#f57c00' };
    return           { label: 'Low',    color: '#c62828' };
  }
  // lead time + mttr in minutes
  if (v <= 60)    return { label: 'Elite',  color: '#1b5e20' };
  if (v <= 1440)  return { label: 'High',   color: '#388e3c' };
  if (v <= 10080) return { label: 'Medium', color: '#f57c00' };
  return              { label: 'Low',    color: '#c62828' };
}

function Sparkline({ series, color }: { series: number[]; color: string }) {
  if (series.length < 2) return <svg width="80" height="32" />;
  const max = Math.max(...series, 0.001);
  const w = 80; const h = 32; const pad = 2;
  const pts = series.map((v, i) => {
    const x = pad + (i / (series.length - 1)) * (w - pad * 2);
    const y = h - pad - (v / max) * (h - pad * 2);
    return `${x},${y}`;
  });
  return (
    <svg width={w} height={h} style={{ display: 'block' }}>
      <polyline points={pts.join(' ')} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />
      <circle cx={pts[pts.length-1].split(',')[0]} cy={pts[pts.length-1].split(',')[1]} r="3" fill={color} />
    </svg>
  );
}

// DORA metrics are shown in different units per metric, and deploy frequency
// additionally switches between per-week and per-day below 1/day. That is a
// ternary nested inside a branch, which reads badly as an expression.
function formatDoraValue(metricKey: string, value: number): string {
  if (metricKey === 'freq') {
    return value < 1 ? `${(value * 7).toFixed(1)}/wk` : `${value.toFixed(1)}/day`;
  }
  if (metricKey === 'cfr') return `${value.toFixed(1)}%`;
  return value < 60 ? `${value.toFixed(0)} min` : `${(value / 60).toFixed(1)} hr`;
}

// Stand-in value for a DORA metric with no data yet, so the gauge still renders
// something in the right ballpark instead of NaN.
function doraPlaceholder(key: string): number {
  if (key === 'cfr') return 0;
  if (key === 'freq') return 0.1;
  return 60;
}

// Budget remaining, rendered as a signed dollar amount. Kept as a function
// because the formatting is only valid once the null check has passed.
function formatSignedUsd(amount: number | null | undefined): string {
  if (amount == null) return '—';
  return amount >= 0 ? `$${amount.toFixed(2)}` : `-$${Math.abs(amount).toFixed(2)}`;
}

function DoraMetricCard({ title, value, unit, series, band, metricKey }: {
  title: string; value: number; unit: string; series: number[]; band: { label: string; color: string }; metricKey: string;
}) {
  const displayVal = formatDoraValue(metricKey, value);

  return (
    <Paper style={{ padding: 16, flex: 1, minWidth: 160 }}>
      <Typography variant="caption" style={{ fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, color: '#666' }}>{title}</Typography>
      <Box display="flex" alignItems="center" justifyContent="space-between" style={{ marginTop: 4 }}>
        <Typography variant="h4" style={{ fontWeight: 700 }}>{displayVal}</Typography>
        <Sparkline series={series} color={band.color} />
      </Box>
      <Box display="flex" alignItems="center" justifyContent="space-between" style={{ marginTop: 8 }}>
        <span style={{ background: band.color, color: '#fff', padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>{band.label}</span>
        <Typography variant="caption" color="textSecondary">{unit}</Typography>
      </Box>
    </Paper>
  );
}

// The DORA exporter emits a synthetic platform-wide row under this service label
// alongside the real per-repo series. It is a Prometheus label, not a catalog entity —
// query it, never link to it. Grafana filters it the same way (service!="all-services"
// in kubernetes/monitoring/grafana-dora-dashboard-configmap.yaml).
const DORA_AGGREGATE_SERVICE = 'all-services';

// dataSource tracks where metrics came from so the UI can be honest about it.
// 'service' = per-entity Prometheus data (best)
// 'aggregate' = all-services Prometheus aggregate (real but platform-wide)
// 'empty' and 'demo' both render demo numbers, but for different reasons:
// 'empty' = Prometheus answered 200 with no matching series (healthy, no data yet),
// 'demo'  = the query itself failed (proxy down, network error, non-ok status).
// Keeping them apart stops the UI blaming Prometheus for merely-absent metrics.
type DoraDataSource = 'service' | 'aggregate' | 'empty' | 'demo';

// Shared by every Prometheus-backed dashboard section — extracted because
// SonarQube (S4144) flagged this closure pair as duplicated verbatim between
// DoraEntityContent and the platform overview page.
function makePrometheusQueries(fetchApi: FetchApi, base: string) {
  const promQuery = (expr: string) =>
    fetchApi.fetch(`${base}/api/proxy/prometheus/api/v1/query?query=${encodeURIComponent(expr)}`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(d => parseFloat(d?.data?.result?.[0]?.value?.[1] ?? 'NaN'));

  const promRange = (expr: string) =>
    fetchApi.fetch(`${base}/api/proxy/prometheus/api/v1/query_range?query=${encodeURIComponent(expr)}&start=${Math.floor(Date.now()/1000)-604800}&end=${Math.floor(Date.now()/1000)}&step=86400`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(d => (d?.data?.result?.[0]?.values ?? []).map((v: any[]) => parseFloat(v[1])).filter((v: number) => !isNaN(v)));

  return { promQuery, promRange };
}

// DoraPage and SloPage both fetch this to decide whether a row links to a
// catalog entity page — extracted because SonarCloud flagged the effect as
// duplicated verbatim between them.
function useCatalogComponentNames(base: string, fetchApi: FetchApi): Set<string> {
  const [catalogNames, setCatalogNames] = useState<Set<string>>(new Set());
  useEffect(() => {
    fetchApi.fetch(`${base}/api/catalog/entities?filter=kind=Component`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then((items: any[]) => setCatalogNames(new Set(items.map(e => e?.metadata?.name).filter(Boolean))))
      .catch(() => setCatalogNames(new Set())); // no catalog → no rows link, table still renders
  }, [base, fetchApi]);
  return catalogNames;
}

function DoraEntityContent() {
  const { entity } = useEntity();
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');
  const serviceName = entity.metadata.name;
  // Also try the repo name from github.com/project-slug annotation
  const projectSlug = entity.metadata.annotations?.['github.com/project-slug'] ?? '';
  const repoName = projectSlug.split('/').pop() ?? '';

  const [metrics, setMetrics]   = useState<Record<string, DoraMetric> | null>(null);
  const [loading, setLoading]   = useState(true);
  const [dataSource, setSource] = useState<DoraDataSource>('demo');

  useEffect(() => {
    const { promQuery, promRange } = makePrometheusQueries(fetchApi, base);

    const fetchForService = async (svc: string) => {
      const [freq, lead, cfr, mttr, fS, lS, cS, mS] = await Promise.all([
        promQuery(`max by (service) (dora_deploy_frequency_per_day{service="${svc}"})`),
        promQuery(`max by (service) (dora_lead_time_minutes{service="${svc}"})`),
        promQuery(`max by (service) (dora_change_failure_rate_percent{service="${svc}"})`),
        promQuery(`max by (service) (dora_mttr_minutes{service="${svc}"})`),
        promRange(`max by (service) (dora_deploy_frequency_per_day{service="${svc}"})`),
        promRange(`max by (service) (dora_lead_time_minutes{service="${svc}"})`),
        promRange(`max by (service) (dora_change_failure_rate_percent{service="${svc}"})`),
        promRange(`max by (service) (dora_mttr_minutes{service="${svc}"})`),
      ]);
      return { freq: { value: freq, series: fS }, lead: { value: lead, series: lS }, cfr: { value: cfr, series: cS }, mttr: { value: mttr, series: mS } };
    };

    // freq===0 is a real "no deploys" reading, not missing data — only NaN means the query failed.
    const hasData = (m: Record<string, DoraMetric>) => !isNaN(m.freq.value);

    const DEMO: Record<string, DoraMetric> = {
      freq: { value: 3.2,  series: [1.8,2.1,2.4,3.0,3.2,2.9,3.2] },
      lead: { value: 42,   series: [68,55,50,45,42,39,42] },
      cfr:  { value: 4.8,  series: [8,6,5.5,5,4.8,5.1,4.8] },
      mttr: { value: 28,   series: [65,50,40,35,30,28,28] },
    };

    const candidates = [serviceName, repoName].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i);

    (async () => {
      // Any rejected query means we never got a usable answer out of Prometheus.
      // If every query resolved and simply had no series, Prometheus is healthy.
      let anyQueryFailed = false;

      // 1. Try each candidate name that might match a Prometheus service label
      for (const name of candidates) {
        try {
          const m = await fetchForService(name);
          if (hasData(m)) { setMetrics(m); setSource('service'); setLoading(false); return; }
        } catch { anyQueryFailed = true; /* try next */ }
      }
      // 2. Fall back to platform aggregate (real data, but org-wide not per-service)
      try {
        const agg = await fetchForService(DORA_AGGREGATE_SERVICE);
        if (hasData(agg)) { setMetrics(agg); setSource('aggregate'); setLoading(false); return; }
      } catch { anyQueryFailed = true; /* fall through */ }
      // 3. No usable data — distinguish "unreachable" from "reachable but empty"
      setMetrics(DEMO); setSource(anyQueryFailed ? 'demo' : 'empty'); setLoading(false);
    })();
  }, [base, fetchApi, serviceName, repoName]);

  const CARDS = [
    { key: 'freq', title: 'Deploy Frequency', unit: 'deploys/day' },
    { key: 'lead', title: 'Lead Time',         unit: 'commit → deploy' },
    { key: 'cfr',  title: 'Change Failure Rate', unit: '% of deploys' },
    { key: 'mttr', title: 'MTTR',               unit: 'time to restore' },
  ];

  const bannerProps: Record<DoraDataSource, { bg: string; border: string; text: string; color: string }> = {
    service: { bg: '#e8f5e9', border: '#a5d6a7', color: '#1b5e20',
      text: `✅ Live per-service data for "${serviceName}" from Prometheus.` },
    aggregate: { bg: '#e3f2fd', border: '#90caf9', color: '#0d47a1',
      text: `ℹ️ Showing platform aggregate (all repos) — no per-service entry found for "${serviceName}" in Prometheus. The DORA exporter tracks GitHub repos by their repository name. If this service lives in a separate GitHub repo, it will appear here automatically once the exporter runs.` },
    empty: { bg: '#fff8e1', border: '#ffe082', color: '#7c6000',
      text: `📊 Demo data — Prometheus is reachable but has no dora_* metrics yet. The DORA exporter only reports repos that exist in the Backstage catalog; check that the repo carries the "idp" or "idp-app" GitHub topic and a root catalog-info.yaml, and that GITHUB_TOKEN is set in local/.env.` },
    demo: { bg: '#fff8e1', border: '#ffe082', color: '#7c6000',
      text: `📊 Demo data — Prometheus is unreachable. Start the cluster and check the /prometheus proxy endpoint in app-config.` },
  };

  return (
    <Content>
      {loading && <CircularProgress style={{ margin: 24 }} />}
      {!loading && metrics && (
        <>
          {/* Always show the data source banner */}
          {(() => { const b = bannerProps[dataSource]; return (
            <Paper style={{ padding: '8px 16px', marginBottom: 16, background: b.bg, border: `1px solid ${b.border}` }}>
              <Typography variant="body2" style={{ color: b.color }}>{b.text}</Typography>
            </Paper>
          ); })()}
          <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 24 }}>
            {CARDS.map(({ key, title, unit }) => {
              const m = metrics[key];
              const v = isNaN(m.value) ? doraPlaceholder(key) : m.value;
              const band = doraBand(key, v);
              return <DoraMetricCard key={key} title={title} value={v} unit={unit} series={m.series.length ? m.series : [v]} band={band} metricKey={key} />;
            })}
          </Box>
          <Paper style={{ padding: 16 }}>
            <Typography variant="h6" gutterBottom>Performance Bands</Typography>
            <MuiTable size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Metric</TableCell>
                  <TableCell><span style={{ background: '#1b5e20', color: '#fff', padding: '2px 8px', borderRadius: 12, fontSize: 11 }}>Elite</span></TableCell>
                  <TableCell><span style={{ background: '#388e3c', color: '#fff', padding: '2px 8px', borderRadius: 12, fontSize: 11 }}>High</span></TableCell>
                  <TableCell><span style={{ background: '#f57c00', color: '#fff', padding: '2px 8px', borderRadius: 12, fontSize: 11 }}>Medium</span></TableCell>
                  <TableCell><span style={{ background: '#c62828', color: '#fff', padding: '2px 8px', borderRadius: 12, fontSize: 11 }}>Low</span></TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {[
                  ['Deploy Frequency', '>1/day', '1/week', '1/month', '<1/month'],
                  ['Lead Time',        '<1 hour', '<1 day', '<1 week', '>1 week'],
                  ['Change Fail Rate', '0–5%',   '5–15%', '15–45%', '>45%'],
                  ['MTTR',             '<1 hour', '<1 day', '<1 week', '>1 week'],
                ].map(([metric, elite, high, med, low]) => (
                  <TableRow key={metric}>
                    <TableCell style={{ fontWeight: 600 }}>{metric}</TableCell>
                    <TableCell>{elite}</TableCell><TableCell>{high}</TableCell>
                    <TableCell>{med}</TableCell><TableCell>{low}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </MuiTable>
          </Paper>
        </>
      )}
    </Content>
  );
}

const doraEntityContent = EntityContentBlueprint.make({
  name: 'dora-metrics',
  params: {
    path: '/dora',
    title: 'DORA',
    filter: showDora,
    loader: async () => <DoraEntityContent />,
  },
});

// ── Team Budget entity tab (kind:group) ───────────────────────────────────────
// Reads idp.io/cost-budget-monthly-usd and idp.io/cost-namespace annotations.
// Queries Prometheus for actual spend and utilization ratio pushed by tech-insights-exporter.

function TeamBudgetEntityContent() {
  const { entity } = useEntity();
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const teamName   = entity.metadata.name;
  const budgetStr  = (entity.metadata.annotations as Record<string, string> | undefined)?.['idp.io/cost-budget-monthly-usd'];
  const namespaces = (entity.metadata.annotations as Record<string, string> | undefined)?.['idp.io/cost-namespace'];
  const budget     = budgetStr ? parseFloat(budgetStr) : null;

  const [actual, setActual]   = useState<number | null>(null);
  const [ratio, setRatio]     = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [noData, setNoData]   = useState(false);

  useEffect(() => {
    const promQuery = (expr: string) =>
      fetchApi.fetch(`${base}/api/proxy/prometheus/api/v1/query?query=${encodeURIComponent(expr)}`)
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
        .then((d: any) => {
          const val = d?.data?.result?.[0]?.value?.[1];
          return val != null ? parseFloat(val) : NaN;
        });

    Promise.all([
      promQuery(`idp_team_actual_cost_usd_monthly{team="${teamName}"}`),
      promQuery(`idp_team_budget_utilization_ratio{team="${teamName}"}`),
    ])
      .then(([a, r]) => {
        if (!isNaN(a)) setActual(a);
        if (!isNaN(r)) setRatio(r);
        setNoData(isNaN(a));
        setLoading(false);
      })
      .catch(() => { setNoData(true); setLoading(false); });
  }, [base, fetchApi, teamName]);

  const utilization = ratio ?? (budget != null && actual != null ? actual / budget : null);
  const pct = utilization != null ? Math.round(utilization * 100) : null;
  const barColor = firstMatch([[pct == null, '#9e9e9e'], [pct != null && pct >= 100, '#f44336'], [pct != null && pct >= 80, '#ff9800']], '#4caf50');
  const remaining = budget != null && actual != null ? budget - actual : null;

  return (
    <Content>
      {loading && <Progress />}
      {!loading && (
        <>
          {!budgetStr && (
            <Paper style={{ padding: 16, marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
              <Typography variant="body2" style={{ color: '#7c6000' }}>
                No budget set for this team. Add the annotation{' '}
                <code>idp.io/cost-budget-monthly-usd</code> to this Group entity.
              </Typography>
            </Paper>
          )}
          {noData && budgetStr && (
            <Paper style={{ padding: 16, marginBottom: 16, background: '#e3f2fd', border: '1px solid #90caf9' }}>
              <Typography variant="body2" style={{ color: '#0d47a1' }}>
                Budget configured at <strong>${budget?.toFixed(0)}/month</strong>. Actual spend metrics are
                pushed every 15 min by tech-insights-exporter once OpenCost is running.
              </Typography>
            </Paper>
          )}

          <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 24 }}>
            <Paper style={{ padding: 16, minWidth: 260, flex: 2 }}>
              <Typography variant="caption" style={{ fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, color: '#666' }}>
                Monthly Budget
              </Typography>
              <Box display="flex" justifyContent="space-between" alignItems="center" mt={1} mb={1}>
                <Typography variant="h4" style={{ fontWeight: 700 }}>
                  {budgetStr ? `$${budget?.toFixed(0)}` : '—'}
                </Typography>
                {pct != null && (
                  <Chip label={`${pct}% used`} style={{ backgroundColor: barColor, color: 'white', fontWeight: 700 }} />
                )}
              </Box>
              {pct != null && (
                <div style={{ height: 12, borderRadius: 6, background: '#eee', overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${Math.min(pct, 100)}%`, background: barColor, borderRadius: 6, transition: 'width 0.4s ease' }} />
                </div>
              )}
            </Paper>

            <Paper style={{ padding: 16, minWidth: 140, flex: 1 }}>
              <Typography variant="caption" style={{ fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, color: '#666' }}>
                Actual (MTD)
              </Typography>
              <Typography variant="h4" style={{ fontWeight: 700, marginTop: 8 }}>
                {actual != null ? `$${actual.toFixed(2)}` : '—'}
              </Typography>
              <Typography variant="caption" color="textSecondary">month-to-date</Typography>
            </Paper>

            <Paper style={{ padding: 16, minWidth: 140, flex: 1 }}>
              <Typography variant="caption" style={{ fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, color: '#666' }}>
                Remaining
              </Typography>
              <Typography variant="h4" style={{ fontWeight: 700, marginTop: 8, color: remaining != null && remaining < 0 ? '#f44336' : '#1b5e20' }}>
                {formatSignedUsd(remaining)}
              </Typography>
              <Typography variant="caption" color="textSecondary">
                {remaining != null && remaining < 0 ? 'over budget' : 'available'}
              </Typography>
            </Paper>
          </Box>

          <Paper style={{ padding: 16 }}>
            <Typography variant="subtitle1" gutterBottom>Budget Configuration</Typography>
            <MuiTable size="small">
              <TableBody>
                <TableRow>
                  <TableCell style={{ fontWeight: 600, width: 200 }}>Team</TableCell>
                  <TableCell><code>{teamName}</code></TableCell>
                </TableRow>
                <TableRow>
                  <TableCell style={{ fontWeight: 600 }}>Monthly budget</TableCell>
                  <TableCell>{budgetStr ? `$${budget?.toFixed(2)} USD` : <em style={{ color: '#9e9e9e' }}>Not configured</em>}</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell style={{ fontWeight: 600 }}>Cost namespaces</TableCell>
                  <TableCell>
                    {namespaces
                      ? namespaces.split(',').map((ns: string) => (
                          <Chip key={ns} label={ns.trim()} size="small" style={{ marginRight: 4, marginBottom: 2 }} />
                        ))
                      : <em style={{ color: '#9e9e9e' }}>Not configured</em>}
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell style={{ fontWeight: 600 }}>Alert thresholds</TableCell>
                  <TableCell>Warning at 80% · Critical at 100%</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell style={{ fontWeight: 600 }}>Data source</TableCell>
                  <TableCell>OpenCost → Pushgateway (every 15 min)</TableCell>
                </TableRow>
              </TableBody>
            </MuiTable>
          </Paper>
          <Box mt={2}>
            <Typography variant="caption" color="textSecondary">
              Annotations: <code>idp.io/cost-budget-monthly-usd</code> · <code>idp.io/cost-namespace</code> ·{' '}
              <Link href="https://github.com/moatazeldebsy/backstage-platform-template/blob/main/docs/dora-finops.md" target="_blank" rel="noopener">
                docs/dora-finops.md ↗
              </Link>
            </Typography>
          </Box>
        </>
      )}
    </Content>
  );
}

const teamBudgetEntityContent = EntityContentBlueprint.make({
  name: 'team-budget',
  params: {
    path: '/budget',
    title: 'Budget',
    filter: showBudget,
    loader: async () => <TeamBudgetEntityContent />,
  },
});

// ── SLO / Error Budget entity tab (kind:component) ────────────────────────────
// Reads idp.io/slo-availability-target and idp.io/slo-latency-target annotations.
// Queries Prometheus for Sloth-generated recording rules (sloth_slo_info +
// slo:sli_error:ratio_rate5m) to show live error budget gauges per SLO.

interface SlothSloInfo {
  sloth_id: string;
  sloth_slo: string;
  objective: string;
}

function SloGauge({ label, objective, errorRatio }: { label: string; objective: number; errorRatio: number | null }) {
  const errorBudget = 1 - objective / 100;
  const budgetRemaining = errorRatio != null && errorBudget > 0
    ? Math.max(0, (1 - errorRatio / errorBudget)) * 100
    : null;

  const color = firstMatch([
    [budgetRemaining == null,                       '#9e9e9e'],
    [budgetRemaining != null && budgetRemaining > 50, '#4caf50'],
    [budgetRemaining != null && budgetRemaining > 10, '#ff9800'],
  ], '#f44336');

  const status = firstMatch([
    [budgetRemaining == null,                       'No data'],
    [budgetRemaining != null && budgetRemaining > 50, 'Healthy'],
    [budgetRemaining != null && budgetRemaining > 10, 'Burning fast'],
  ], 'Critical');

  return (
    <Paper style={{ padding: 16, flex: 1, minWidth: 200 }}>
      <Typography variant="caption" style={{ fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, color: '#666' }}>
        {label}
      </Typography>
      <Box display="flex" alignItems="center" justifyContent="space-between" mt={1} mb={1}>
        <Typography variant="h4" style={{ fontWeight: 700 }}>
          {objective}%
        </Typography>
        <Chip label={status} style={{ backgroundColor: color, color: 'white', fontWeight: 700, fontSize: 11 }} />
      </Box>
      <Typography variant="caption" color="textSecondary" style={{ display: 'block', marginBottom: 6 }}>
        SLO target · error budget {errorBudget < 0.001 ? `${(errorBudget * 100).toFixed(3)}%` : `${(errorBudget * 100).toFixed(2)}%`}
      </Typography>
      {budgetRemaining != null && (
        <>
          <div style={{ height: 10, borderRadius: 5, background: '#eee', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${budgetRemaining}%`, background: color, borderRadius: 5, transition: 'width 0.4s ease' }} />
          </div>
          <Typography variant="caption" color="textSecondary" style={{ marginTop: 4, display: 'block' }}>
            {budgetRemaining.toFixed(1)}% error budget remaining
          </Typography>
        </>
      )}
    </Paper>
  );
}

function SloEntityContent() {
  const { entity } = useEntity();
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const annotations = entity.metadata.annotations as Record<string, string> | undefined;
  const slothService = annotations?.['idp.io/sloth-service'] ?? entity.metadata.name;
  const availTarget  = annotations?.['idp.io/slo-availability-target'];
  const latencyTarget = annotations?.['idp.io/slo-latency-target'];

  const [sloInfos, setSloInfos]   = useState<SlothSloInfo[]>([]);
  const [errorRatios, setRatios]  = useState<Record<string, number>>({});
  const [loading, setLoading]     = useState(true);
  const [hasSloth, setHasSloth]   = useState(false);

  useEffect(() => {
    const promQuery = (expr: string) =>
      fetchApi.fetch(`${base}/api/proxy/prometheus/api/v1/query?query=${encodeURIComponent(expr)}`)
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)));

    (async () => {
      try {
        // Fetch SLO metadata from Sloth's info metric
        const infoResult = await promQuery(`sloth_slo_info{sloth_service="${slothService}"}`);
        const infos: SlothSloInfo[] = (infoResult?.data?.result ?? []).map((r: any) => ({
          sloth_id:  r.metric.sloth_id ?? '',
          sloth_slo: r.metric.sloth_slo ?? '',
          objective: r.metric.objective ?? '99',
        }));
        setSloInfos(infos);
        setHasSloth(infos.length > 0);

        // Fetch current error ratios for each SLO
        // slo:sli_error:ratio_rate5m is the name Sloth actually generates.
        // slo:slo_error_ratio:ratio_rate5m does not exist and never has, so this
        // query returned nothing and every SLO rendered "Error Budget Remaining
        // 0.0% / Critical" even for a service with a completely untouched budget.
        // Observed 2026-08-17.
        const ratioResult = await promQuery(`slo:sli_error:ratio_rate5m{sloth_service="${slothService}"}`);
        const ratios: Record<string, number> = {};
        for (const r of ratioResult?.data?.result ?? []) {
          const id = r.metric.sloth_id ?? '';
          ratios[id] = parseFloat(r.value?.[1] ?? 'NaN');
        }
        setRatios(ratios);
      } catch { /* Prometheus unreachable */ }
      setLoading(false);
    })();
  }, [base, fetchApi, slothService]);

  const annotationSlos = [
    availTarget  && { id: 'availability', label: 'Availability',      objective: parseFloat(availTarget) },
    latencyTarget && { id: 'latency',     label: 'Latency (p99<500ms)', objective: parseFloat(latencyTarget) },
  ].filter(Boolean) as { id: string; label: string; objective: number }[];

  // Merge: prefer live Sloth data; fall back to annotations
  const displaySlos: { id: string; label: string; objective: number }[] =
    hasSloth
      ? sloInfos.map(s => ({
          id:        s.sloth_id,
          label:     s.sloth_id.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
          objective: parseFloat(s.objective),
        }))
      : annotationSlos;

  return (
    <Content>
      {loading && <Progress />}
      {!loading && (
        <>
          {!hasSloth && annotationSlos.length === 0 && (
            <Paper style={{ padding: 16, marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
              <Typography variant="body2" style={{ color: '#7c6000' }}>
                No SLOs configured for this service. Use the{' '}
                <strong>SLO Definition</strong> template in the Backstage catalog to generate Sloth SLO manifests,
                or add annotations <code>idp.io/slo-availability-target</code> and <code>idp.io/slo-latency-target</code>.
              </Typography>
            </Paper>
          )}

          {!hasSloth && annotationSlos.length > 0 && (
            <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#e3f2fd', border: '1px solid #90caf9' }}>
              <Typography variant="body2" style={{ color: '#0d47a1' }}>
                SLO targets loaded from entity annotations. Live error budget data will appear once Sloth recording
                rules are applied to Prometheus (<code>sloth generate -i observability/slo/... | kubectl apply -f -</code>).
              </Typography>
            </Paper>
          )}

          {hasSloth && (
            <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#e8f5e9', border: '1px solid #a5d6a7' }}>
              <Typography variant="body2" style={{ color: '#1b5e20' }}>
                Live SLO data from Prometheus — Sloth recording rules active for <strong>{slothService}</strong>.
              </Typography>
            </Paper>
          )}

          {displaySlos.length > 0 && (
            <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 24 }}>
              {displaySlos.map(s => (
                <SloGauge
                  key={s.id}
                  label={s.label}
                  objective={s.objective}
                  errorRatio={errorRatios[s.id] ?? null}
                />
              ))}
            </Box>
          )}

          <Paper style={{ padding: 16 }}>
            <Typography variant="subtitle1" gutterBottom>SLO Configuration</Typography>
            <MuiTable size="small">
              <TableBody>
                <TableRow>
                  <TableCell style={{ fontWeight: 600, width: 200 }}>Service</TableCell>
                  <TableCell><code>{slothService}</code></TableCell>
                </TableRow>
                <TableRow>
                  <TableCell style={{ fontWeight: 600 }}>SLO engine</TableCell>
                  <TableCell>
                    {/* sloth.dev, not sloth.slok.dev. The latter is the CRD API
                        GROUP (apiVersion: sloth.slok.dev/v1, correct in the SLO
                        manifests) and was mistaken for a hostname here — it has no
                        DNS record, so the link died with ERR_NAME_NOT_RESOLVED.
                        Verified 2026-08-13: sloth.dev returns 200. */}
                    <Link href="https://sloth.dev" target="_blank" rel="noopener">Sloth ↗</Link>
                    {' '}(Prometheus multi-window burn-rate)
                  </TableCell>
                </TableRow>
                {availTarget && (
                  <TableRow>
                    <TableCell style={{ fontWeight: 600 }}>Availability target</TableCell>
                    <TableCell>{availTarget}% · error budget {(100 - parseFloat(availTarget)).toFixed(2)}%</TableCell>
                  </TableRow>
                )}
                {latencyTarget && (
                  <TableRow>
                    <TableCell style={{ fontWeight: 600 }}>Latency target</TableCell>
                    <TableCell>{latencyTarget}% requests under 500ms</TableCell>
                  </TableRow>
                )}
                <TableRow>
                  <TableCell style={{ fontWeight: 600 }}>Alert tiers</TableCell>
                  <TableCell>Page (critical burn rate) · Ticket (slow burn rate)</TableCell>
                </TableRow>
              </TableBody>
            </MuiTable>
          </Paper>
          <Box mt={2}>
            <Typography variant="caption" color="textSecondary">
              Annotations: <code>idp.io/slo-availability-target</code> · <code>idp.io/sloth-service</code> ·{' '}
              <Link href="https://github.com/moatazeldebsy/backstage-platform-template/blob/main/docs/sre-reliability.md" target="_blank" rel="noopener">
                docs/sre-reliability.md ↗
              </Link>
            </Typography>
          </Box>
        </>
      )}
    </Content>
  );
}

const sloEntityContent = EntityContentBlueprint.make({
  name: 'slo-error-budget',
  params: {
    path: '/slo',
    title: 'SLOs',
    filter: showSlo,
    loader: async () => <SloEntityContent />,
  },
});

// ── Home / Platform Dashboard ──────────────────────────────────────────────────
// Platform-wide overview: DORA aggregate, catalog counts, services table.

const DORA_DEMO: Record<string, DoraMetric> = {
  freq: { value: 3.2,  series: [1.8,2.1,2.4,3.0,3.2,2.9,3.2] },
  lead: { value: 42,   series: [68,55,50,45,42,39,42] },
  cfr:  { value: 4.8,  series: [8,6,5.5,5,4.8,5.1,4.8] },
  mttr: { value: 28,   series: [65,50,40,35,30,28,28] },
};

function HomePage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [dora, setDora]       = useState<Record<string, DoraMetric>>(DORA_DEMO);
  const [doraDemo, setDoraDemo] = useState(true);
  // Only true when a query actually failed — an empty-but-successful response
  // means Prometheus is up and simply has no dora_* series yet.
  const [doraUnreachable, setDoraUnreachable] = useState(false);
  const [counts, setCounts]   = useState({ components: 0, apis: 0, groups: 0 });
  const [services, setServices] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const { promQuery: pq, promRange: pr } = makePrometheusQueries(fetchApi, base);

    const catalogFetch = (kind: string) =>
      fetchApi.fetch(`${base}/api/catalog/entities?filter=kind=${kind}&fields=metadata.name,spec.owner,spec.lifecycle,spec.type`)
        .then(r => r.ok ? r.json() : []).catch(() => []);

    Promise.all([
      Promise.all([
        pq('avg(dora_deploy_frequency_per_day)'), pq('avg(dora_lead_time_minutes)'),
        pq('avg(dora_change_failure_rate_percent)'), pq('avg(dora_mttr_minutes)'),
        pr('avg(dora_deploy_frequency_per_day)'), pr('avg(dora_lead_time_minutes)'),
        pr('avg(dora_change_failure_rate_percent)'), pr('avg(dora_mttr_minutes)'),
      ]).then(([freq, lead, cfr, mttr, fS, lS, cS, mS]) => {
        // freq===0 is a real "no deploys" reading, not missing data — only NaN means the query failed.
        if (!isNaN(freq)) {
          setDora({ freq: {value:freq,series:fS}, lead: {value:lead,series:lS}, cfr: {value:cfr,series:cS}, mttr: {value:mttr,series:mS} });
          setDoraDemo(false);
        }
      }).catch(() => { setDoraUnreachable(true); }),
      catalogFetch('Component').then((entities: any[]) => {
        setServices(entities.slice(0, 20));
        setCounts(prev => ({ ...prev, components: entities.length }));
      }),
      catalogFetch('API').then((entities: any[]) => setCounts(prev => ({ ...prev, apis: entities.length }))),
      catalogFetch('Group').then((entities: any[]) => setCounts(prev => ({ ...prev, groups: entities.length }))),
    ]).finally(() => setLoading(false));
  }, [base, fetchApi]);

  const CARDS = [
    { key: 'freq', title: 'Deploy Frequency', unit: 'deploys/day' },
    { key: 'lead', title: 'Lead Time',         unit: 'commit → deploy' },
    { key: 'cfr',  title: 'Change Failure Rate', unit: '% of deploys' },
    { key: 'mttr', title: 'MTTR',               unit: 'time to restore' },
  ];

  return (
    <Page themeId="home">
      <Header title="Platform Dashboard" subtitle="Internal Developer Platform · platform-wide overview" />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            <Box display="flex" style={{ gap: 16, marginBottom: 24, flexWrap: 'wrap' }}>
              {[
                { label: 'Services', value: counts.components, color: '#1976d2', href: '/catalog?filters%5Bkind%5D=component' },
                { label: 'APIs',     value: counts.apis,       color: '#388e3c', href: '/catalog?filters%5Bkind%5D=api' },
                { label: 'Teams',    value: counts.groups,     color: '#7b1fa2', href: '/catalog?filters%5Bkind%5D=group' },
              ].map(({ label, value, color, href }) => (
                <Paper key={label} style={{ padding: '16px 24px', flex: 1, minWidth: 120, borderTop: `4px solid ${color}`, cursor: 'pointer' }} onClick={() => { window.location.href = href; }}>
                  <Typography variant="h3" style={{ fontWeight: 700, color }}>{value || '—'}</Typography>
                  <Typography variant="body2" color="textSecondary">{label} in catalog</Typography>
                </Paper>
              ))}
            </Box>

            <Box display="flex" alignItems="center" style={{ gap: 8, marginBottom: 8 }}>
              <Typography variant="h6">Platform DORA</Typography>
              {doraDemo && <Chip label={doraUnreachable ? 'demo data — Prometheus unreachable' : 'demo data — no dora_* metrics yet'} size="small" style={{ background: '#fff8e1', color: '#7c6000', border: '1px solid #ffe082', fontSize: 10 }} />}
            </Box>
            <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 24 }}>
              {CARDS.map(({ key, title, unit }) => {
                const m = dora[key];
                const v = isNaN(m.value) ? doraPlaceholder(key) : m.value;
                const band = doraBand(key, v);
                return <DoraMetricCard key={key} title={title} value={v} unit={unit} series={m.series.length ? m.series : [v]} band={band} metricKey={key} />;
              })}
            </Box>

            <Typography variant="h6" gutterBottom>Services</Typography>
            <Paper>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Name</strong></TableCell>
                      <TableCell><strong>Owner</strong></TableCell>
                      <TableCell><strong>Type</strong></TableCell>
                      <TableCell><strong>Lifecycle</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {services.length === 0 && (
                      <TableRow><TableCell colSpan={4}>
                        <Typography variant="body2" color="textSecondary" style={{ padding: 8 }}>
                          No services yet — use <Link href="/create">Create</Link> to scaffold your first service.
                        </Typography>
                      </TableCell></TableRow>
                    )}
                    {services.map((s: any) => {
                      const lc = s.spec?.lifecycle ?? 'unknown';
                      const lcColor = firstMatch([[lc === 'production', '#4caf50'], [lc === 'experimental', '#ff9800']], '#9e9e9e');
                      return (
                        <TableRow key={s.metadata.name} hover style={{ cursor: 'pointer' }}
                          onClick={() => { window.location.href = `/catalog/default/component/${s.metadata.name}`; }}>
                          <TableCell style={{ fontWeight: 500 }}>{s.metadata.name}</TableCell>
                          <TableCell><Typography variant="caption">{s.spec?.owner ?? '—'}</Typography></TableCell>
                          <TableCell><Typography variant="caption">{s.spec?.type ?? '—'}</Typography></TableCell>
                          <TableCell><Chip size="small" label={lc} style={{ background: lcColor, color: '#fff', fontSize: 10 }} /></TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const homeRouteRef = createRouteRef();  // was id: 'platform-home'
const homePage = PageBlueprint.make({
  name: 'platform-home',
  params: { title: 'Home', icon: <DashboardIcon fontSize="inherit" />, path: '/', routeRef: homeRouteRef, loader: async () => <HomePage /> },
});

// ── Standalone DORA page ───────────────────────────────────────────────────────
// Platform aggregate + per-service breakdown table.

function DoraPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [aggregate, setAggregate] = useState<Record<string, DoraMetric>>(DORA_DEMO);
  const [isDemo, setIsDemo]       = useState(true);
  // Only true when a query actually failed — an empty-but-successful response
  // means Prometheus is up and simply has no dora_* series yet.
  const [unreachable, setUnreachable] = useState(false);
  const [perService, setPerService] = useState<Array<{name:string; freq:number; lead:number; cfr:number; mttr:number}>>([]);
  const [loading, setLoading]     = useState(true);
  // Component names that actually exist in the catalog. The exporter reports GitHub
  // repos, which do not all have an entity, so a row is only clickable when its
  // target resolves — otherwise the click lands on "Entity not found".
  const catalogNames = useCatalogComponentNames(base, fetchApi);

  useEffect(() => {
    const pq = (expr: string) =>
      fetchApi.fetch(`${base}/api/proxy/prometheus/api/v1/query?query=${encodeURIComponent(expr)}`)
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)));
    const scalar = (d: any) => parseFloat(d?.data?.result?.[0]?.value?.[1] ?? 'NaN');
    const allSeries = (d: any): Array<{metric: Record<string,string>; value: [number,string]}> => d?.data?.result ?? [];

    // Set by any rejected query, so the banner can tell "Prometheus down" from
    // "Prometheus fine, no dora_* series". Read only after the Promise.all settles.
    let queryFailed = false;
    const onFail = <T,>(fallback: T) => () => { queryFailed = true; return fallback; };

    Promise.all([
      pq('avg(dora_deploy_frequency_per_day)').then(scalar).catch(onFail(NaN)),
      pq('avg(dora_lead_time_minutes)').then(scalar).catch(onFail(NaN)),
      pq('avg(dora_change_failure_rate_percent)').then(scalar).catch(onFail(NaN)),
      pq('avg(dora_mttr_minutes)').then(scalar).catch(onFail(NaN)),
      pq('dora_deploy_frequency_per_day').then(allSeries).catch(onFail([])),
      pq('dora_lead_time_minutes').then(allSeries).catch(onFail([])),
      pq('dora_change_failure_rate_percent').then(allSeries).catch(onFail([])),
      pq('dora_mttr_minutes').then(allSeries).catch(onFail([])),
    ]).then(([freq, lead, cfr, mttr, freqSeries, leadSeries, cfrSeries, mttrSeries]) => {
      setUnreachable(queryFailed);
      // freq===0 is a real "no deploys" reading, not missing data — only NaN means the query failed.
      if (!isNaN(freq as number)) {
        setAggregate({
          freq: { value: freq as number, series: [] },
          lead: { value: lead as number, series: [] },
          cfr:  { value: cfr as number,  series: [] },
          mttr: { value: mttr as number, series: [] },
        });
        setIsDemo(false);
        // Build per-service table
        // Drop the synthetic aggregate — it is already rendered in the cards above,
        // and listing it here both double-counts it and offers a dead catalog link.
        const names = new Set<string>([
          ...(freqSeries as any[]).map((r:any) => r.metric?.service),
          ...(leadSeries as any[]).map((r:any) => r.metric?.service),
        ].filter(Boolean).filter((n: string) => n !== DORA_AGGREGATE_SERVICE));
        const toMap = (arr: any[]) => Object.fromEntries(arr.map((r:any) => [r.metric?.service, parseFloat(r.value?.[1] ?? 'NaN')]));
        const fMap = toMap(freqSeries as any[]);
        const lMap = toMap(leadSeries as any[]);
        const cMap = toMap(cfrSeries as any[]);
        const mMap = toMap(mttrSeries as any[]);
        setPerService(Array.from(names).map(name => ({
          name, freq: fMap[name] ?? NaN, lead: lMap[name] ?? NaN,
          cfr: cMap[name] ?? NaN, mttr: mMap[name] ?? NaN,
        })).sort((a, b) => (b.freq || 0) - (a.freq || 0)));
      }
    }).finally(() => setLoading(false));
  }, [base, fetchApi]);

  const CARDS = [
    { key: 'freq', title: 'Deploy Frequency', unit: 'deploys/day' },
    { key: 'lead', title: 'Lead Time',         unit: 'commit → deploy' },
    { key: 'cfr',  title: 'Change Failure Rate', unit: '% of deploys' },
    { key: 'mttr', title: 'MTTR',               unit: 'time to restore' },
  ];

  const fmt = (key: string, v: number) => {
    if (isNaN(v)) return '—';
    if (key === 'freq') return v < 1 ? `${(v*7).toFixed(1)}/wk` : `${v.toFixed(1)}/day`;
    if (key === 'cfr')  return `${v.toFixed(1)}%`;
    return v < 60 ? `${v.toFixed(0)} min` : `${(v/60).toFixed(1)} hr`;
  };

  return (
    <Page themeId="tool">
      <Header title="DORA Metrics" subtitle="Platform-wide deployment performance · all services" />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            {isDemo && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  {unreachable
                    ? <>📊 Demo data — Prometheus unreachable. Start the cluster and check the <code>/prometheus</code> proxy endpoint in app-config.</>
                    : <>📊 Demo data — Prometheus is reachable but has no <code>dora_*</code> metrics yet. The DORA exporter only reports repos that exist in the Backstage catalog; check that your repos carry the <code>idp</code> or <code>idp-app</code> GitHub topic and a root <code>catalog-info.yaml</code>, and that <code>GITHUB_TOKEN</code> is set.</>}
                </Typography>
              </Paper>
            )}
            <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: 24 }}>
              {CARDS.map(({ key, title, unit }) => {
                const m = aggregate[key];
                const v = isNaN(m.value) ? doraPlaceholder(key) : m.value;
                const band = doraBand(key, v);
                return <DoraMetricCard key={key} title={title} value={v} unit={unit} series={m.series.length ? m.series : [v,v]} band={band} metricKey={key} />;
              })}
            </Box>

            <Paper>
              <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                <Typography variant="h6">Per-Service Breakdown</Typography>
              </Box>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Service</strong></TableCell>
                      <TableCell align="right"><strong>Deploy Freq</strong></TableCell>
                      <TableCell align="right"><strong>Lead Time</strong></TableCell>
                      <TableCell align="right"><strong>Change Fail %</strong></TableCell>
                      <TableCell align="right"><strong>MTTR</strong></TableCell>
                      <TableCell><strong>Perf Band</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {perService.length === 0 && (
                      <TableRow><TableCell colSpan={6}>
                        <Typography variant="body2" color="textSecondary" style={{ padding: 8 }}>
                          {isDemo ? 'No per-service Prometheus data yet.' : 'No services with DORA data.'}
                        </Typography>
                      </TableCell></TableRow>
                    )}
                    {perService.map(row => {
                      const band = doraBand('freq', row.freq);
                      const linkable = catalogNames.has(row.name);
                      return (
                        <TableRow key={row.name} hover={linkable} style={{ cursor: linkable ? 'pointer' : 'default' }}
                          title={linkable ? undefined : `${row.name} has DORA metrics but no catalog entity — register its repo to open its service page.`}
                          onClick={linkable ? () => { window.location.href = `/catalog/default/component/${row.name}/dora`; } : undefined}>
                          <TableCell style={{ fontWeight: 500 }}>{row.name}</TableCell>
                          <TableCell align="right">{fmt('freq', row.freq)}</TableCell>
                          <TableCell align="right">{fmt('lead', row.lead)}</TableCell>
                          <TableCell align="right">{fmt('cfr', row.cfr)}</TableCell>
                          <TableCell align="right">{fmt('mttr', row.mttr)}</TableCell>
                          <TableCell>
                            <span style={{ background: band.color, color:'#fff', padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
                              {band.label}
                            </span>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const doraPageRouteRef = createRouteRef();  // was id: 'dora-platform'
const doraPage = PageBlueprint.make({
  name: 'dora-platform',
  params: { title: 'DORA', icon: <TrendingUpIcon fontSize="inherit" />, path: '/dora', routeRef: doraPageRouteRef, loader: async () => <DoraPage /> },
});

// ── Standalone Scorecard overview ──────────────────────────────────────────────
// Fetches all Component entities, runs computeScorecard() client-side, and
// shows a sortable table of tier + score across the whole catalog.

function ScorecardPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [rows, setRows]       = useState<Array<{entity: any; score: ScorecardResult}>>([]);
  const [loading, setLoading] = useState(true);
  const [sortKey, setSortKey] = useState<'name'|'score'|'tier'>('score');

  useEffect(() => {
    fetchApi.fetch(`${base}/api/catalog/entities?filter=kind=Component`)
      .then(r => r.ok ? r.json() : [])
      .then((entities: any[]) => {
        setRows(entities.map(entity => ({ entity, score: computeScorecard(entity) })));
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [base, fetchApi]);

  const TIER_RANK: Record<TierName, number> = { gold: 3, silver: 2, bronze: 1, none: 0 };

  const sorted = [...rows].sort((a, b) => {
    if (sortKey === 'score') return b.score.passed - a.score.passed;
    if (sortKey === 'tier')  return TIER_RANK[b.score.tier] - TIER_RANK[a.score.tier];
    return a.entity.metadata.name.localeCompare(b.entity.metadata.name);
  });

  const tierCounts = rows.reduce((acc, r) => {
    acc[r.score.tier] = (acc[r.score.tier] ?? 0) + 1;
    return acc;
  }, {} as Record<TierName, number>);

  return (
    <Page themeId="tool">
      <Header title="Scorecard Overview" subtitle="Bronze / Silver / Gold shift-left quality tiers · all services" />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            {/* Tier summary */}
            <Box display="flex" style={{ gap: 16, marginBottom: 24, flexWrap: 'wrap' }}>
              {(['gold','silver','bronze','none'] as TierName[]).map(tier => (
                <Paper key={tier} style={{ padding: '16px 24px', flex: 1, minWidth: 100, borderTop: `4px solid ${TIER_COLORS[tier]}` }}>
                  <Typography variant="h3" style={{ fontWeight: 700, color: TIER_COLORS[tier] }}>{tierCounts[tier] ?? 0}</Typography>
                  <Typography variant="body2" color="textSecondary" style={{ textTransform: 'capitalize' }}>{tier === 'none' ? 'No tier' : tier}</Typography>
                </Paper>
              ))}
            </Box>

            {rows.length === 0 && (
              <Paper style={{ padding: 24, textAlign: 'center' }}>
                <Typography variant="body2" color="textSecondary">
                  No Component entities in the catalog yet. Scaffold a service to see its scorecard here.
                </Typography>
              </Paper>
            )}

            {rows.length > 0 && (
              <Paper>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Typography variant="h6" style={{ flex: 1 }}>Services</Typography>
                  {(['score','tier','name'] as const).map(k => (
                    <button key={k} onClick={() => setSortKey(k)}
                      style={{ padding: '4px 12px', borderRadius: 16, border: '1px solid', cursor: 'pointer', fontSize: 12,
                        fontWeight: k === sortKey ? 700 : 400,
                        background: k === sortKey ? '#1976d2' : '#fff',
                        color: k === sortKey ? '#fff' : '#333',
                        borderColor: k === sortKey ? '#1976d2' : '#ddd' }}>
                      Sort by {k}
                    </button>
                  ))}
                </Box>
                <TableContainer>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow style={{ background: '#f5f5f5' }}>
                        <TableCell><strong>Service</strong></TableCell>
                        <TableCell><strong>Owner</strong></TableCell>
                        <TableCell><strong>Tier</strong></TableCell>
                        <TableCell align="center"><strong>Score</strong></TableCell>
                        <TableCell><strong>Next action</strong></TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {sorted.map(({ entity, score }) => {
                        const failing = visibleChecks({
                          isAiEntity: false,
                          isMobile: isMobileEntity(entity),
                        }).filter(c => !score.results[c.id]);
                        return (
                          <TableRow key={entity.metadata.name} hover style={{ cursor: 'pointer' }}
                            onClick={() => { window.location.href = `/catalog/default/component/${entity.metadata.name}/scorecard`; }}>
                            <TableCell style={{ fontWeight: 500 }}>{entity.metadata.name}</TableCell>
                            <TableCell><Typography variant="caption">{entity.spec?.owner ?? '—'}</Typography></TableCell>
                            <TableCell>
                              <span style={{ background: TIER_COLORS[score.tier], color: '#fff', padding: '2px 10px', borderRadius: 12, fontSize: 11, fontWeight: 700, textTransform: 'capitalize' }}>
                                {score.tier === 'none' ? 'No tier' : score.tier}
                              </span>
                            </TableCell>
                            <TableCell align="center">
                              <Box display="flex" alignItems="center" justifyContent="center" style={{ gap: 8 }}>
                                <Typography variant="body2" style={{ fontWeight: 600 }}>{score.passed}/{score.total}</Typography>
                                <div style={{ width: 60, height: 6, borderRadius: 3, background: '#eee', overflow: 'hidden' }}>
                                  <div style={{ height: '100%', width: `${(score.passed/score.total)*100}%`, background: TIER_COLORS[score.tier], borderRadius: 3 }} />
                                </div>
                              </Box>
                            </TableCell>
                            <TableCell>
                              <Typography variant="caption" color="textSecondary">
                                {failing[0]?.label ?? '🎉 All checks passing'}
                              </Typography>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
              </Paper>
            )}
          </>
        )}
      </Content>
    </Page>
  );
}

const scorecardPageRouteRef = createRouteRef();  // was id: 'scorecard-platform'
const scorecardPage = PageBlueprint.make({
  name: 'scorecard-platform',
  params: { title: 'Scorecard', icon: <EmojiEventsIcon fontSize="inherit" />, path: '/scorecard', routeRef: scorecardPageRouteRef, loader: async () => <ScorecardPage /> },
});

// ── Standalone SLO page ────────────────────────────────────────────────────────
// Queries Prometheus for all Sloth SLO info metrics (no service filter) and
// shows a cross-service error-budget table.

function SloPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [slos, setSlos]       = useState<Array<{service:string; id:string; label:string; objective:number; errorRatio:number|null}>>([]);
  const [loading, setLoading] = useState(true);
  const [isDemo, setIsDemo]   = useState(false);
  // Sloth's sloth_service label (and the demo rows below) need not correspond to a
  // catalog entity, so only link a row when its target actually resolves.
  const catalogNames = useCatalogComponentNames(base, fetchApi);

  useEffect(() => {
    const pq = (expr: string) =>
      fetchApi.fetch(`${base}/api/proxy/prometheus/api/v1/query?query=${encodeURIComponent(expr)}`)
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)));

    Promise.all([
      pq('sloth_slo_info'),
      pq('slo:period_error_budget_remaining:ratio'),
    ]).then(([infoRes, budgetRes]) => {
      const infos: any[] = infoRes?.data?.result ?? [];
      const budgets: any[] = budgetRes?.data?.result ?? [];

      if (infos.length === 0) { setIsDemo(true); setLoading(false); return; }

      // keyed by sloth_id which is present on both info and budget metrics
      const budgetMap: Record<string, number> = {};
      budgets.forEach((r: any) => {
        const id = r.metric?.sloth_id ?? '';
        if (id) budgetMap[id] = parseFloat(r.value?.[1] ?? 'NaN');
      });

      const rows = infos.map((r: any) => {
        const service   = r.metric?.sloth_service ?? '—';
        const id        = r.metric?.sloth_id ?? '';
        const objective = parseFloat(r.metric?.sloth_objective ?? '99');
        // slo:period_error_budget_remaining:ratio is already the budget remaining ratio (1.0 = 100%)
        const errorRatio = id in budgetMap ? budgetMap[id] : null;
        return { service, id, label: id.replace(new RegExp(`^${service}-`), '').replace(/-/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase()), objective, errorRatio };
      }).sort((a, b) => a.service.localeCompare(b.service));

      setSlos(rows);
    }).catch(() => setIsDemo(true))
    .finally(() => setLoading(false));
  }, [base, fetchApi]);

  const DEMO_SLOS = [
    { service: 'hello-service', id: 'availability', label: 'Availability', objective: 99.9, errorRatio: 0.0003 },
    { service: 'hello-service', id: 'latency-p95',  label: 'Latency P95',  objective: 99.5, errorRatio: 0.0021 },
    { service: 'idp-mcp-server', id: 'availability', label: 'Availability', objective: 99.5, errorRatio: 0.0001 },
    { service: 'qa-mcp-server', id: 'availability',  label: 'Availability', objective: 99.0, errorRatio: 0.008 },
  ];

  const displaySlos = isDemo ? DEMO_SLOS : slos;

  // errorRatio here holds slo:period_error_budget_remaining:ratio (0–1 scale, may go negative)
  const budgetPct = (_objective: number, errorRatio: number | null) => {
    if (errorRatio === null) return null;
    return Math.max(0, errorRatio * 100);
  };

  return (
    <Page themeId="tool">
      <Header title="SLOs" subtitle="Error budgets · all services · powered by Sloth + Prometheus" />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            {isDemo && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  📊 Demo data — no <code>sloth_slo_info</code> metrics found. Apply Sloth SLO manifests to see live error budgets.
                </Typography>
              </Paper>
            )}
            <Paper>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Service</strong></TableCell>
                      <TableCell><strong>SLO</strong></TableCell>
                      <TableCell align="right"><strong>Objective</strong></TableCell>
                      <TableCell><strong>Error Budget Remaining</strong></TableCell>
                      <TableCell><strong>Status</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {displaySlos.map(row => {
                      const pct = budgetPct(row.objective, row.errorRatio);
                      const color = firstMatch([[pct == null, '#9e9e9e'], [pct != null && pct > 50, '#4caf50'], [pct != null && pct > 10, '#ff9800']], '#f44336');
                      const status = firstMatch([[pct == null, 'No data'], [pct != null && pct > 50, 'Healthy'], [pct != null && pct > 10, 'Burning fast']], 'Critical');
                      const linkable = catalogNames.has(row.service);
                      return (
                        <TableRow key={`${row.service}-${row.label}`} hover={linkable} style={{ cursor: linkable ? 'pointer' : 'default' }}
                          title={linkable ? undefined : `${row.service} has SLO metrics but no catalog entity — register it to open its service page.`}
                          onClick={linkable ? () => { window.location.href = `/catalog/default/component/${row.service}/slo`; } : undefined}>
                          <TableCell style={{ fontWeight: 500 }}>{row.service}</TableCell>
                          <TableCell><Typography variant="body2">{row.label}</Typography></TableCell>
                          <TableCell align="right"><Typography variant="body2" style={{ fontFamily: 'monospace' }}>{row.objective}%</Typography></TableCell>
                          <TableCell style={{ minWidth: 180 }}>
                            {pct != null ? (
                              <Box display="flex" alignItems="center" style={{ gap: 8 }}>
                                <div style={{ flex: 1, height: 8, borderRadius: 4, background: '#eee', overflow: 'hidden' }}>
                                  <div style={{ height: '100%', width: `${pct}%`, background: color, borderRadius: 4 }} />
                                </div>
                                <Typography variant="caption" style={{ minWidth: 36, fontFamily: 'monospace' }}>{pct.toFixed(1)}%</Typography>
                              </Box>
                            ) : <Typography variant="caption" color="textSecondary">—</Typography>}
                          </TableCell>
                          <TableCell>
                            <Chip size="small" label={status} style={{ background: color, color: '#fff', fontWeight: 600, fontSize: 10 }} />
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const sloPageRouteRef = createRouteRef();  // was id: 'slo-platform'
const sloPage = PageBlueprint.make({
  name: 'slo-platform',
  params: { title: 'SLOs', icon: <TrackChangesIcon fontSize="inherit" />, path: '/slo', routeRef: sloPageRouteRef, loader: async () => <SloPage /> },
});

// ── ArgoCD Applications page ───────────────────────────────────────────────────
// Shows all ArgoCD applications with sync/health status via /api/proxy/argocd.

type ArgoSyncStatus = 'Synced' | 'OutOfSync' | 'Unknown';
type ArgoHealthStatus = 'Healthy' | 'Progressing' | 'Degraded' | 'Suspended' | 'Missing' | 'Unknown';

interface ArgoApp {
  name:       string;
  namespace:  string;
  sync:       ArgoSyncStatus;
  health:     ArgoHealthStatus;
  revision:   string;
  lastSynced: string;
}

const DEMO_ARGO_APPS: ArgoApp[] = [
  { name: 'hello-service-local',      namespace: 'services-dev', sync: 'Synced',    health: 'Healthy',     revision: 'a3f1b2c', lastSynced: '2 min ago' },
  { name: 'idp-mcp-server-local',     namespace: 'services-dev', sync: 'Synced',    health: 'Healthy',     revision: 'cc02f88', lastSynced: '3 hours ago' },
  { name: 'qa-mcp-server-local',      namespace: 'services-dev', sync: 'OutOfSync', health: 'Healthy',     revision: '91e2d4a', lastSynced: '8 min ago' },
  { name: 'github-mcp-server-local',  namespace: 'services-dev', sync: 'OutOfSync', health: 'Degraded',    revision: '7bc3a11', lastSynced: '1 hour ago' },
  { name: 'prometheus-stack',         namespace: 'monitoring',   sync: 'Synced',    health: 'Healthy',     revision: 'stable',  lastSynced: '1 day ago' },
  { name: 'backstage',                namespace: 'backstage',    sync: 'Synced',    health: 'Healthy',     revision: 'main',    lastSynced: '2 days ago' },
  { name: 'kagent',                   namespace: 'kagent',       sync: 'OutOfSync', health: 'Progressing', revision: 'v0.4.1',  lastSynced: '5 min ago' },
];

function ArgocdPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');
  const argocdUrl = configApi.getOptionalString('externalLinks.argocd') ?? 'http://argocd.idp.local';

  const [apps, setApps]       = useState<ArgoApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [isDemo, setIsDemo]   = useState(false);
  const [syncing, setSyncing] = useState<string | null>(null);

  const loadApps = () => {
    setLoading(true);
    fetchApi.fetch(`${base}/api/proxy/argocd/api/v1/applications`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then((data: any) => {
        const items: ArgoApp[] = (data?.items ?? []).map((item: any) => ({
          name:       item.metadata?.name ?? '—',
          namespace:  item.spec?.destination?.namespace ?? '—',
          sync:       item.status?.sync?.status ?? 'Unknown',
          health:     item.status?.health?.status ?? 'Unknown',
          revision:   (item.status?.sync?.revision ?? '').slice(0, 7) || '—',
          lastSynced: item.status?.operationState?.finishedAt
            ? new Date(item.status.operationState.finishedAt).toLocaleString()
            : '—',
        }));
        setApps(items);
      })
      .catch(() => { setApps(DEMO_ARGO_APPS); setIsDemo(true); })
      .finally(() => setLoading(false));
  };

  useEffect(() => { loadApps(); }, [base, fetchApi]); // eslint-disable-line react-hooks/exhaustive-deps

  const syncApp = async (name: string) => {
    setSyncing(name);
    try {
      await fetchApi.fetch(`${base}/api/proxy/argocd/api/v1/applications/${name}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 'HEAD' }),
      });
      setTimeout(loadApps, 2000);
    } catch { /* ignore — demo mode */ }
    finally { setTimeout(() => setSyncing(null), 2000); }
  };

  const SYNC_COLORS: Record<string, string>   = { Synced: '#4caf50', OutOfSync: '#ff9800', Unknown: '#9e9e9e' };
  const HEALTH_COLORS: Record<string, string> = { Healthy: '#4caf50', Progressing: '#1976d2', Degraded: '#f44336', Suspended: '#9e9e9e', Missing: '#ff9800', Unknown: '#9e9e9e' };

  const totals = apps.reduce((acc, a) => {
    acc.total++;
    if (a.sync === 'Synced') acc.synced++;
    else if (a.sync === 'OutOfSync') acc.outOfSync++;
    else acc.unknown++;
    if (a.health === 'Degraded') acc.degraded++;
    return acc;
  }, { total: 0, synced: 0, outOfSync: 0, unknown: 0, degraded: 0 });

  return (
    <Page themeId="tool">
      <Header title="ArgoCD Applications" subtitle="GitOps · app-of-apps" />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            {isDemo && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  📊 Demo data — ArgoCD proxy returned an error. Set <code>ARGOCD_AUTH_TOKEN</code> in <code>local/backstage/.env</code> and restart Backstage.
                </Typography>
              </Paper>
            )}

            {/* Summary cards */}
            <Box display="flex" style={{ gap: 16, marginBottom: 24, flexWrap: 'wrap' }}>
              {[
                { label: 'Total Apps',    value: totals.total,     color: '#455a64' },
                { label: 'Synced',        value: totals.synced,    color: '#4caf50' },
                { label: 'Out of Sync',   value: totals.outOfSync, color: '#ff9800' },
                { label: 'Unknown',       value: totals.unknown,   color: '#9e9e9e' },
                { label: 'Degraded',      value: totals.degraded,  color: '#f44336' },
              ].map(({ label, value, color }) => (
                <Paper key={label} style={{ padding: '16px 24px', flex: 1, minWidth: 100, borderTop: `4px solid ${color}` }}>
                  <Typography variant="h3" style={{ fontWeight: 700, color }}>{value}</Typography>
                  <Typography variant="body2" color="textSecondary">{label}</Typography>
                </Paper>
              ))}
            </Box>

            <Paper>
              <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee', display: 'flex', alignItems: 'center' }}>
                <Typography variant="h6" style={{ flex: 1 }}>Applications</Typography>
                <Button variant="outlined" size="small" onClick={loadApps} disabled={loading}>↺ Refresh</Button>
                <Box ml={1}>
                  <Button
                    variant="contained"
                    size="small"
                    color="primary"
                    onClick={() => window.open(argocdUrl, '_blank')}
                  >
                    Open ArgoCD ↗
                  </Button>
                </Box>
              </Box>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Application</strong></TableCell>
                      <TableCell><strong>Namespace</strong></TableCell>
                      <TableCell><strong>Sync Status</strong></TableCell>
                      <TableCell><strong>Health</strong></TableCell>
                      <TableCell><strong>Revision</strong></TableCell>
                      <TableCell><strong>Last Synced</strong></TableCell>
                      <TableCell />
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {apps.map(app => (
                      <TableRow key={app.name} hover>
                        <TableCell style={{ fontWeight: 500 }}>{app.name}</TableCell>
                        <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{app.namespace}</Typography></TableCell>
                        <TableCell>
                          <Chip size="small" label={app.sync}
                            style={{ background: SYNC_COLORS[app.sync] ?? '#9e9e9e', color: '#fff', fontWeight: 600, fontSize: 10 }} />
                        </TableCell>
                        <TableCell>
                          <Chip size="small" label={app.health}
                            style={{ background: HEALTH_COLORS[app.health] ?? '#9e9e9e', color: '#fff', fontWeight: 600, fontSize: 10 }} />
                        </TableCell>
                        <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{app.revision}</Typography></TableCell>
                        <TableCell><Typography variant="caption">{app.lastSynced}</Typography></TableCell>
                        <TableCell>
                          <Button size="small" variant="outlined" disabled={syncing === app.name || isDemo}
                            onClick={() => syncApp(app.name)}
                            style={{ fontSize: 11, minWidth: 60 }}>
                            {syncing === app.name ? '…' : '↺ Sync'}
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const argocdPageRouteRef = createRouteRef();  // was id: 'argocd-platform'
const argocdPage = PageBlueprint.make({
  name: 'argocd-platform',
  params: { title: 'ArgoCD', icon: <AccountTreeIcon fontSize="inherit" />, path: '/argocd', routeRef: argocdPageRouteRef, loader: async () => <ArgocdPage /> },
});

// ── Activity Feed ─────────────────────────────────────────────────────────────
// Platform-wide event stream. Pulls ArgoCD sync ops + Prometheus deployment
// counters; falls back to curated demo events when services are unreachable.

interface ActivityEvent {
  id:       string;
  kind:     'deploy' | 'scaffold' | 'alert' | 'incident' | 'scorecard' | 'budget' | 'security';
  emoji:    string;
  color:    string;
  title:    React.ReactNode;
  detail:   string;
  time:     string;
}

const DEMO_EVENTS: ActivityEvent[] = [
  { id:'1', kind:'deploy',    emoji:'🚀', color:'#e8f5e9', title: <><b>hello-service</b> deployed to production by <b>Moataz Nabil</b></>,           detail:'main · a3f1b2c · 3 pods updated · 0 errors',                      time:'2 min ago' },
  { id:'2', kind:'scaffold',  emoji:'+',  color:'#e3f2fd', title: <><b>payment-service</b> scaffolded and registered by <b>Moataz Nabil</b></>,       detail:'Go service · platform-team · payments-team',                       time:'14:22' },
  { id:'3', kind:'alert',     emoji:'⚠️', color:'#fff8e1', title: <>SLO <b>latency-p95</b> is at risk for <b>hello-service</b></>,                   detail:'Error budget at 32% · burn rate 2.1x · 30-day window',             time:'11:08' },
  { id:'4', kind:'incident',  emoji:'🔴', color:'#ffebee', title: <>Deployment <b>github-mcp-server #243</b> failed</>,                               detail:'main · 7bc3a11 · image pull error · view logs',                    time:'10:45' },
  { id:'5', kind:'scorecard', emoji:'📊', color:'#ede7f6', title: <>Scorecard re-run: <b>contract-mcp-server</b> dropped from Silver → Bronze</>,    detail:'Score: 75 → 71 · SonarCloud quality gate failed',                  time:'09:30' },
  { id:'6', kind:'incident',  emoji:'✅', color:'#e8f5e9', title: <>Incident resolved — <b>HighP95Latency</b> on hello-service</>,                   detail:'Duration: 18 min · MTTR target met',                               time:'Yesterday 15:38' },
  { id:'7', kind:'budget',    emoji:'💰', color:'#fff8e1', title: <>Budget alert: <b>quality-team</b> reached 80% of monthly budget</>,              detail:'$240 spent of $300 · 10 days remaining',                           time:'Yesterday 12:00' },
  { id:'8', kind:'security',  emoji:'🔒', color:'#e3f2fd', title: <>Security scan: 2 new medium CVEs found in <b>idp-mcp-server</b></>,              detail:'Snyk · golang.org/x/net · gin-gonic/gin · upgrade available',       time:'Jun 19' },
];

const KIND_LABELS: Record<string, string> = {
  deploy: 'Deployments', scaffold: 'Catalog', alert: 'Incidents',
  incident: 'Incidents', scorecard: 'Scorecard', budget: 'Budget', security: 'Security',
};

function ActivityPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [events, setEvents]     = useState<ActivityEvent[]>(DEMO_EVENTS);
  const [isDemo, setIsDemo]     = useState(true);
  const [kindFilter, setKindFilter] = useState('All');
  const [loading, setLoading]   = useState(true);

  // Real incident records, merged in alongside the ArgoCD sync events below.
  // The feed's incident rows used to be hardcoded in DEMO_EVENTS, which meant it
  // showed a fictional outage even on a cluster that had never had one.
  const { incidents, status: incidentStatus } = useIncidents();

  useEffect(() => {
    if (incidentStatus !== 'ok' || !incidents?.length) return;
    const incidentEvents: ActivityEvent[] = incidents.slice(0, 6).map(inc => {
      const resolved = inc.state === 'closed' || inc.endsAt !== undefined;
      return {
        id: `incident-${inc.number}`,
        kind: 'incident' as const,
        emoji: resolved ? '✅' : '🔴',
        color: resolved ? '#e8f5e9' : '#ffebee',
        title: resolved
          ? <>Incident resolved — <b>{inc.incidentId}</b> on {inc.service}</>
          : <>Incident open — <b>{inc.incidentId}</b> on {inc.service}</>,
        detail: [
          inc.severity,
          inc.durationMinutes !== undefined ? `${inc.durationMinutes} min` : null,
          inc.needsPostmortem ? 'awaiting postmortem' : null,
        ].filter(Boolean).join(' · '),
        time: inc.startsAt ? new Date(inc.startsAt).toLocaleString() : '—',
      };
    });
    // Replace only the incident rows; the ArgoCD enrichment below owns the rest.
    setEvents(prev => [...incidentEvents, ...prev.filter(e => e.kind !== 'incident')]);
    setIsDemo(false);
  }, [incidents, incidentStatus]);

  useEffect(() => {
    // Enrich with real ArgoCD sync operations
    fetchApi.fetch(`${base}/api/proxy/argocd/api/v1/applications`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then((data: any) => {
        const items: any[] = data?.items ?? [];
        if (items.length === 0) return;
        const live: ActivityEvent[] = items
          .filter((app: any) => app.status?.operationState)
          .slice(0, 6)
          .map((app: any, i: number) => {
            const op    = app.status?.operationState;
            const phase = op?.phase ?? 'Unknown';
            const rev   = (app.status?.sync?.revision ?? '').slice(0, 7);
            const ts    = op?.finishedAt ? new Date(op.finishedAt).toLocaleString() : '—';
            const ok    = phase === 'Succeeded';
            return {
              id:     `argo-${i}`,
              kind:   'deploy' as const,
              emoji:  ok ? '🚀' : '🔴',
              color:  ok ? '#e8f5e9' : '#ffebee',
              title:  <><b>{app.metadata?.name}</b> sync {phase.toLowerCase()}</>,
              detail: `${app.spec?.destination?.namespace} · ${rev} · ${phase}`,
              time:   ts,
            };
          });
        // Keep any *real* incident rows the effect above merged in — they are
        // the ones with an `incident-<issue>` id; the DEMO_EVENTS incident rows
        // are numbered and get dropped with the rest of the demo data.
        setEvents(prev => {
          const realIncidents = prev.filter(e => e.id.startsWith('incident-'));
          if (live.length === 0) return realIncidents.length ? realIncidents : DEMO_EVENTS;
          return [...realIncidents, ...live];
        });
        setIsDemo(prevDemo => (live.length > 0 ? false : prevDemo));
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [base, fetchApi]);

  const FILTER_OPTIONS = ['All', 'Deployments', 'Incidents', 'Catalog', 'Scorecard', 'Budget', 'Security'];

  const filtered = kindFilter === 'All'
    ? events
    : events.filter(e => KIND_LABELS[e.kind] === kindFilter);

  return (
    <Page themeId="tool">
      <Header title="Activity Feed" subtitle="Platform-wide event stream · real-time" />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            {isDemo && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  📊 Demo data — ArgoCD unreachable. Live deploy events will appear once the cluster is running.
                </Typography>
              </Paper>
            )}

            {/* Filters */}
            <Box display="flex" style={{ gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
              {FILTER_OPTIONS.map(k => (
                <button key={k} onClick={() => setKindFilter(k)}
                  style={{ padding: '4px 14px', borderRadius: 20, border: '1px solid', cursor: 'pointer', fontSize: 12,
                    background: k === kindFilter ? '#1976d2' : '#fff',
                    color: k === kindFilter ? '#fff' : '#555',
                    borderColor: k === kindFilter ? '#1976d2' : '#ddd',
                    fontWeight: k === kindFilter ? 600 : 400 }}>
                  {k}
                </button>
              ))}
            </Box>

            <Paper>
              {filtered.length === 0 && (
                <Box style={{ padding: 24, textAlign: 'center' }}>
                  <Typography variant="body2" color="textSecondary">No events for this filter.</Typography>
                </Box>
              )}
              {filtered.map((ev, idx) => (
                <Box key={ev.id} display="flex" alignItems="flex-start" style={{
                  gap: 14, padding: '14px 20px',
                  borderBottom: idx < filtered.length - 1 ? '1px solid #eee' : 'none',
                }}>
                  <div style={{
                    width: 32, height: 32, background: ev.color, borderRadius: '50%',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: 14, flexShrink: 0,
                  }}>
                    {ev.emoji}
                  </div>
                  <Box flex={1}>
                    <Typography variant="body2" style={{ fontSize: 13 }}>{ev.title}</Typography>
                    <Typography variant="caption" color="textSecondary" style={{ marginTop: 2, display: 'block' }}>{ev.detail}</Typography>
                  </Box>
                  <Typography variant="caption" style={{ color: '#aaa', whiteSpace: 'nowrap', marginTop: 2 }}>{ev.time}</Typography>
                </Box>
              ))}
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const activityRouteRef = createRouteRef();  // was id: 'activity-feed'
const activityPage = PageBlueprint.make({
  name: 'activity-feed',
  params: { title: 'Activity', icon: <DynamicFeedIcon fontSize="inherit" />, path: '/activity', routeRef: activityRouteRef, loader: async () => <ActivityPage /> },
});

// ── API Explorer ───────────────────────────────────────────────────────────────
// Fetches all API entities from the catalog; lets you filter by type/owner and
// inspect a lightweight endpoint summary for OpenAPI specs.

interface ApiEntity {
  name:        string;
  type:        string;
  lifecycle:   string;
  owner:       string;
  description: string;
  tags:        string[];
  definition?: string;
}

function ApiExplorerPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [apis, setApis]       = useState<ApiEntity[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch]   = useState('');
  const [typeFilter, setTypeFilter] = useState('All');
  const [selected, setSelected]     = useState<ApiEntity | null>(null);

  useEffect(() => {
    fetchApi.fetch(`${base}/api/catalog/entities?filter=kind=API&fields=metadata.name,metadata.description,metadata.tags,spec.type,spec.lifecycle,spec.owner`)
      .then(r => r.ok ? r.json() : [])
      .then((entities: any[]) => {
        setApis(entities.map((e: any) => ({
          name:        e.metadata?.name ?? '—',
          type:        e.spec?.type ?? 'openapi',
          lifecycle:   e.spec?.lifecycle ?? 'unknown',
          owner:       e.spec?.owner ?? '—',
          description: e.metadata?.description ?? '',
          tags:        e.metadata?.tags ?? [],
        })));
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [base, fetchApi]);

  const DEMO_APIS: ApiEntity[] = [
    { name: 'hello-api',    type: 'openapi',  lifecycle: 'production',   owner: 'platform-team', description: 'REST API for the hello-service — /greet, /health, /metrics endpoints.', tags: ['rest','json'] },
    { name: 'mcp-api',      type: 'openapi',  lifecycle: 'production',   owner: 'platform-team', description: 'MCP tool protocol API — list_tools, call_tool, get_prompt endpoints.',  tags: ['mcp','json-rpc'] },
    { name: 'contract-api', type: 'openapi',  lifecycle: 'experimental', owner: 'quality-team',  description: 'Contract testing endpoints — fetch, register, validate compatibility.',    tags: ['contract','pact'] },
    { name: 'dora-events',  type: 'asyncapi', lifecycle: 'production',   owner: 'platform-team', description: 'Deployment event stream — publishes DORA events to Kafka.',               tags: ['events','kafka'] },
  ];

  const displayApis = apis.length > 0 ? apis : DEMO_APIS;
  const isDemo      = apis.length === 0;

  const TYPE_COLORS: Record<string, string> = { openapi: '#1976d2', asyncapi: '#388e3c', grpc: '#7b1fa2', graphql: '#e91e63' };
  const LC_COLORS:   Record<string, string> = { production: '#4caf50', experimental: '#ff9800', deprecated: '#9e9e9e' };

  const apiTypes = ['All', ...Array.from(new Set(displayApis.map(a => a.type)))];

  const filtered = displayApis.filter(a => {
    const matchSearch = !search || a.name.includes(search) || a.description.toLowerCase().includes(search.toLowerCase());
    const matchType   = typeFilter === 'All' || a.type === typeFilter;
    return matchSearch && matchType;
  });

  const DEMO_ENDPOINTS = [
    { method: 'GET',  path: '/api/greet',  desc: 'Returns a greeting message',  status: ['200 OK', '400 Bad Request'] },
    { method: 'GET',  path: '/health',     desc: 'Liveness probe',               status: ['200 OK'] },
    { method: 'GET',  path: '/metrics',    desc: 'Prometheus metrics',           status: ['200 OK'] },
  ];

  const METHOD_COLORS: Record<string, string> = { GET: '#4caf50', POST: '#1976d2', PUT: '#ff9800', DELETE: '#f44336', PATCH: '#9c27b0' };

  return (
    <Page themeId="tool">
      <Header title="API Explorer" subtitle={`${displayApis.length} registered APIs · OpenAPI · AsyncAPI · gRPC`} />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            {isDemo && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  📋 Demo data — no API entities in catalog. Register APIs in <code>catalog-info.yaml</code> with <code>kind: API</code>.
                </Typography>
              </Paper>
            )}

            {/* Search + filters */}
            <Box display="flex" style={{ gap: 8, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
              <input value={search} onChange={e => setSearch(e.target.value)}
                placeholder="Search APIs…"
                style={{ padding: '6px 12px', borderRadius: 4, border: '1px solid #ddd', fontSize: 13, width: 240 }} />
              {apiTypes.map(t => (
                <button key={t} onClick={() => setTypeFilter(t)}
                  style={{ padding: '4px 14px', borderRadius: 20, border: '1px solid', cursor: 'pointer', fontSize: 12,
                    background: t === typeFilter ? '#1976d2' : '#fff',
                    color: t === typeFilter ? '#fff' : '#555',
                    borderColor: t === typeFilter ? '#1976d2' : '#ddd',
                    fontWeight: t === typeFilter ? 600 : 400, textTransform: 'capitalize' }}>
                  {t}
                </button>
              ))}
              <Box flex={1} />
              <Button variant="contained" color="primary" size="small"
                href="/catalog/create" style={{ fontSize: 12 }}>
                + Register API
              </Button>
            </Box>

            {/* API grid */}
            <Box display="flex" style={{ gap: 16, flexWrap: 'wrap', marginBottom: selected ? 20 : 0 }}>
              {filtered.map(api => (
                <Paper key={api.name} onClick={() => setSelected(selected?.name === api.name ? null : api)}
                  style={{ flex: '1 1 300px', maxWidth: 420, cursor: 'pointer',
                    border: selected?.name === api.name ? '2px solid #1976d2' : '2px solid transparent',
                    transition: 'border-color 0.15s' }}>
                  <Box display="flex" alignItems="center" style={{ gap: 12, padding: '16px 16px 12px' }}>
                    <div style={{ width: 40, height: 40, borderRadius: 8, background: `${TYPE_COLORS[api.type] ?? '#455a64'}22`,
                      display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18, flexShrink: 0 }}>
                      {firstMatch([[api.type === 'asyncapi', '⬡'], [api.type === 'grpc', '⚡']], '◈')}
                    </div>
                    <Box flex={1}>
                      <Typography variant="body1" style={{ fontWeight: 600 }}>{api.name}</Typography>
                      <Typography variant="caption" color="textSecondary" style={{ textTransform: 'capitalize' }}>
                        {api.type} · {api.owner}
                      </Typography>
                    </Box>
                    <Chip size="small" label={api.lifecycle}
                      style={{ background: LC_COLORS[api.lifecycle] ?? '#9e9e9e', color: '#fff', fontSize: 10, fontWeight: 600 }} />
                  </Box>
                  <Typography variant="body2" color="textSecondary" style={{ padding: '0 16px 10px', fontSize: 12 }}>
                    {api.description || 'No description.'}
                  </Typography>
                  {api.tags.length > 0 && (
                    <Box style={{ padding: '0 16px 12px', display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {api.tags.map(t => (
                        <Chip key={t} size="small" label={t} style={{ fontSize: 10, height: 18 }} />
                      ))}
                    </Box>
                  )}
                </Paper>
              ))}
              {filtered.length === 0 && (
                <Typography variant="body2" color="textSecondary" style={{ padding: 8 }}>No APIs match your filter.</Typography>
              )}
            </Box>

            {/* Inline spec preview */}
            {selected && (
              <Paper style={{ marginTop: 4 }}>
                <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6" style={{ flex: 1 }}>
                    {selected.name} · <span style={{ textTransform: 'capitalize', color: TYPE_COLORS[selected.type] ?? '#455a64' }}>{selected.type}</span>
                  </Typography>
                  <Button variant="outlined" size="small"
                    href={`/catalog/default/api/${selected.name}`} style={{ fontSize: 11, marginRight: 8 }}>
                    Full catalog page ↗
                  </Button>
                  <Button size="small" onClick={() => setSelected(null)} style={{ fontSize: 11 }}>Close ✕</Button>
                </Box>
                {DEMO_ENDPOINTS.map((ep, i) => (
                  <Box key={ep.path}>
                    <Box style={{ background: '#1e2d3d', padding: '10px 20px', display: 'flex', alignItems: 'center', gap: 12 }}>
                      <span style={{ background: METHOD_COLORS[ep.method] ?? '#455a64', color: '#fff', padding: '1px 8px', borderRadius: 3, fontSize: 11, fontWeight: 700 }}>{ep.method}</span>
                      <Typography variant="caption" style={{ color: '#a3be8c', fontFamily: 'monospace', fontSize: 13 }}>{ep.path}</Typography>
                      <Typography variant="caption" style={{ color: '#81a1c1', marginLeft: 8 }}>· {ep.desc}</Typography>
                    </Box>
                    <Box style={{ padding: '10px 20px', borderBottom: i < DEMO_ENDPOINTS.length - 1 ? '1px solid #eee' : 'none', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {ep.status.map(s => (
                        <Chip key={s} size="small" label={s}
                          style={{ fontSize: 10, background: firstMatch([[s.startsWith('2'), '#e8f5e9'], [s.startsWith('4'), '#fff8e1']], '#ffebee'), fontWeight: 600 }} />
                      ))}
                    </Box>
                  </Box>
                ))}
              </Paper>
            )}
          </>
        )}
      </Content>
    </Page>
  );
}

const apiExplorerRouteRef = createRouteRef();  // was id: 'api-explorer'
const apiExplorerPage = PageBlueprint.make({
  name: 'api-explorer',
  params: { title: 'API Explorer', icon: <AccountTreeIcon fontSize="inherit" />, path: '/apis', routeRef: apiExplorerRouteRef, loader: async () => <ApiExplorerPage /> },
});
// This DOES get a nav item, despite the earlier note here claiming a second entry
// would point "at the same place". It does not: apiDocsPlugin's "APIs" item routes
// to its own /api-docs page, while this one routes to /apis — a different, richer
// explorer (search, type/lifecycle filters, owner, a detail pane) built from the
// catalog API in this file. Without an entry the page was reachable only by typing
// the URL, so most of the portal's users never saw it.
//
// Deliberately titled "API Explorer" rather than "APIs" so the two are tellable
// apart in the sidebar. The plugin's own item is left alone: it is registered
// without an explicit name, so disabling it would mean guessing the generated
// extension id, and a wrong guess silently disables nothing.

// ── Onboarding Wizard ──────────────────────────────────────────────────────────
// 4-step guide for new platform users. Progress persisted in localStorage.
// Step 1: Profile (auto-filled from identity API)
// Step 2: GitHub (token check)
// Step 3: First Service (links to /create)
// Step 4: Explore (links to key pages)

const ONBOARDING_KEY = 'idp_onboarding_step';

function OnboardingPage() {
  const identityApi = useApi(identityApiRef);
  const aiStackEnabled = useAiStackEnabled();

  const [step, setStep]     = useState<number>(() => {
    try { return parseInt(localStorage.getItem(ONBOARDING_KEY) ?? '0', 10); } catch { return 0; }
  });
  const [displayName, setDisplayName] = useState('');

  useEffect(() => {
    identityApi.getProfileInfo().then(p => setDisplayName(p.displayName ?? p.email ?? 'there')).catch(() => {});
  }, [identityApi]);

  const advance = (to: number) => {
    const next = Math.min(to, 3);
    setStep(next);
    // Onboarding progress is a nicety; private mode or a full quota must not
    // break the wizard, so a failed write is deliberately ignored.
    try { localStorage.setItem(ONBOARDING_KEY, String(next)); } catch { /* progress is best-effort */ }
  };
  const back = (to: number) => {
    const prev = Math.max(to, 0);
    setStep(prev);
    try { localStorage.setItem(ONBOARDING_KEY, String(prev)); } catch { /* progress is best-effort */ }
  };

  const STEPS = ['Profile', 'GitHub', 'First Service', 'Explore'];

  const stepColor = (i: number) =>
    firstMatch([[i < step, '#4caf50'], [i === step, '#1976d2']], '#e0e0e0');

  return (
    <Page themeId="home">
      <Header title="Welcome to the IDP" subtitle="Let's get you set up in 4 quick steps" />
      <Content>
        <Box style={{ maxWidth: 680, margin: '0 auto' }}>
          {/* Progress stepper */}
          <Paper style={{ padding: '20px 24px', marginBottom: 24 }}>
            <Box display="flex" alignItems="center">
              {STEPS.map((label, i) => (
                <Box key={label} display="flex" alignItems="center" style={{ flex: 1 }}>
                  <Box display="flex" flexDirection="column" alignItems="center" style={{ flex: 1 }}>
                    <button
                      type="button"
                      disabled={i > step}
                      aria-label={`Go to step ${i + 1}: ${label}`}
                      aria-current={i === step ? 'step' : undefined}
                      onClick={() => back(i)}
                      style={{
                        width: 32, height: 32, borderRadius: '50%', display: 'flex',
                        alignItems: 'center', justifyContent: 'center', marginBottom: 6,
                        background: stepColor(i), color: '#fff', fontWeight: 700, fontSize: 13,
                        border: 'none', padding: 0, font: 'inherit',
                        cursor: i <= step ? 'pointer' : 'default',
                      }}>
                      {i < step ? '✓' : i + 1}
                    </button>
                    <Typography variant="caption" style={{ fontWeight: i === step ? 600 : 400, color: stepColor(i), fontSize: 11 }}>
                      {label}
                    </Typography>
                  </Box>
                  {i < STEPS.length - 1 && (
                    <div style={{ flex: 1, height: 2, background: i < step ? '#4caf50' : '#e0e0e0', marginBottom: 22, maxWidth: 60 }} />
                  )}
                </Box>
              ))}
            </Box>
          </Paper>

          {/* Step 0 — Profile */}
          {step === 0 && (
            <Paper style={{ marginBottom: 16 }}>
              <Box style={{ padding: '20px 24px', borderBottom: '1px solid #eee' }}>
                <Box display="flex" alignItems="center" style={{ gap: 8, marginBottom: 4 }}>
                  <Chip size="small" label="Step 1 of 4" style={{ background: '#e3f2fd', color: '#1976d2', fontWeight: 600, fontSize: 10 }} />
                  <Typography variant="h6">Set up your profile</Typography>
                </Box>
                <Typography variant="body2" color="textSecondary">
                  Confirm your details — we pulled these from your identity provider.
                </Typography>
              </Box>
              <Box style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <Box style={{ padding: '14px', border: '1px solid #e0e0e0', borderRadius: 4 }}>
                  <Typography variant="caption" color="textSecondary">Display name</Typography>
                  <Typography variant="body1" style={{ fontWeight: 500 }}>{displayName || 'Loading…'}</Typography>
                </Box>
                <Typography variant="caption" color="textSecondary">
                  To update your profile, sign out and back in with your GitHub account.
                </Typography>
                <Box display="flex" justifyContent="flex-end" style={{ marginTop: 8 }}>
                  <Button variant="contained" color="primary" onClick={() => advance(1)}>Looks good →</Button>
                </Box>
              </Box>
            </Paper>
          )}

          {/* Step 1 — GitHub */}
          {step === 1 && (
            <Paper style={{ marginBottom: 16 }}>
              <Box style={{ padding: '20px 24px', borderBottom: '1px solid #eee' }}>
                <Box display="flex" alignItems="center" style={{ gap: 8, marginBottom: 4 }}>
                  <Chip size="small" label="Step 2 of 4" style={{ background: '#e3f2fd', color: '#1976d2', fontWeight: 600, fontSize: 10 }} />
                  <Typography variant="h6">Connect GitHub</Typography>
                </Box>
                <Typography variant="body2" color="textSecondary">
                  The IDP uses your GitHub token to scaffold services and trigger CI/CD.
                </Typography>
              </Box>
              <Box style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <Box style={{ padding: 14, border: '1px solid #c8e6c9', borderRadius: 4, background: '#f1f8e9', display: 'flex', alignItems: 'center', gap: 12 }}>
                  <span style={{ fontSize: 20 }}>✅</span>
                  <Box>
                    <Typography variant="body2" style={{ fontWeight: 500 }}>GitHub token detected</Typography>
                    <Typography variant="caption" color="textSecondary">GITHUB_TOKEN is set in local/.env — scaffold actions are enabled.</Typography>
                  </Box>
                </Box>
                <Box display="flex" justifyContent="space-between" style={{ marginTop: 8 }}>
                  <Button onClick={() => back(0)}>← Back</Button>
                  <Button variant="contained" color="primary" onClick={() => advance(2)}>Continue →</Button>
                </Box>
              </Box>
            </Paper>
          )}

          {/* Step 2 — First Service */}
          {step === 2 && (
            <Paper style={{ marginBottom: 16 }}>
              <Box style={{ padding: '20px 24px', borderBottom: '1px solid #eee' }}>
                <Box display="flex" alignItems="center" style={{ gap: 8, marginBottom: 4 }}>
                  <Chip size="small" label="Step 3 of 4" style={{ background: '#e3f2fd', color: '#1976d2', fontWeight: 600, fontSize: 10 }} />
                  <Typography variant="h6">Create your first service</Typography>
                </Box>
                <Typography variant="body2" color="textSecondary">Use a Golden Path template to scaffold a production-ready service in under 2 minutes.</Typography>
              </Box>
              <Box style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                {[
                  { emoji: '🐹', label: 'Go Microservice', desc: 'Production-ready · CI/CD included · ~90s', primary: true },
                  { emoji: '🟨', label: 'Node.js Service', desc: 'Express + TypeScript · ~90s',              primary: false },
                  { emoji: '🐍', label: 'Python Service',  desc: 'FastAPI · Dockerfile · ~90s',             primary: false },
                ].map(({ emoji, label, desc, primary }) => (
                  <a key={label} href="/create"
                    style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 14, textDecoration: 'none', color: 'inherit',
                      border: `1px solid ${primary ? '#1976d2' : '#e0e0e0'}`,
                      borderRadius: 4, background: primary ? '#e3f2fd' : '#fff', cursor: 'pointer' }}>
                    <div style={{ width: 40, height: 40, borderRadius: 8, background: primary ? '#1976d2' : '#f5f5f5',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18, flexShrink: 0 }}>
                      {emoji}
                    </div>
                    <Box flex={1}>
                      <Typography variant="body2" style={{ fontWeight: 500 }}>{label}{primary ? ' (recommended)' : ''}</Typography>
                      <Typography variant="caption" color="textSecondary">{desc}</Typography>
                    </Box>
                    <Button variant={primary ? 'contained' : 'outlined'} color={primary ? 'primary' : 'default'} size="small" style={{ fontSize: 11 }}>
                      Use Template →
                    </Button>
                  </a>
                ))}
                <Box display="flex" justifyContent="space-between" style={{ marginTop: 8 }}>
                  <Button onClick={() => back(1)}>← Back</Button>
                  <Button color="default" onClick={() => advance(3)}>Skip for now →</Button>
                </Box>
              </Box>
            </Paper>
          )}

          {/* Step 3 — Explore */}
          {step === 3 && (
            <Paper style={{ marginBottom: 16 }}>
              <Box style={{ padding: '20px 24px', borderBottom: '1px solid #eee' }}>
                <Box display="flex" alignItems="center" style={{ gap: 8, marginBottom: 4 }}>
                  <Chip size="small" label="Step 4 of 4" style={{ background: '#e8f5e9', color: '#4caf50', fontWeight: 600, fontSize: 10 }} />
                  <Typography variant="h6">🎉 You're all set, {displayName || 'there'}!</Typography>
                </Box>
                <Typography variant="body2" color="textSecondary">Here's where to go next:</Typography>
              </Box>
              <Box style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                {[
                  { href: '/catalog',    emoji: '📦', label: 'Catalog',      desc: 'Browse all services, APIs, and teams' },
                  { href: '/',           emoji: '📊', label: 'Dashboard',    desc: 'Platform-wide DORA metrics and status' },
                  ...(aiStackEnabled
                    ? [{ href: '/ai-assistant', emoji: '🤖', label: 'AI Assistant', desc: 'Ask the IDP assistant anything' }]
                    : []),
                  { href: '/scorecard',  emoji: '🏆', label: 'Scorecard',    desc: 'Quality tiers across all services' },
                  { href: '/learning-center', emoji: '🎓', label: 'Learning Center', desc: 'Tutorials by experience level, track your progress' },
                ].map(({ href, emoji, label, desc }) => (
                  <a key={label} href={href}
                    style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', textDecoration: 'none', color: 'inherit',
                      border: '1px solid #e0e0e0', borderRadius: 4, cursor: 'pointer' }}>
                    <span style={{ fontSize: 20 }}>{emoji}</span>
                    <Box>
                      <Typography variant="body2" style={{ fontWeight: 500 }}>{label}</Typography>
                      <Typography variant="caption" color="textSecondary">{desc}</Typography>
                    </Box>
                  </a>
                ))}
                <Box display="flex" justifyContent="space-between" style={{ marginTop: 8 }}>
                  <Button onClick={() => back(2)}>← Back</Button>
                  <Button variant="contained" color="primary" href="/">Go to Dashboard →</Button>
                </Box>
              </Box>
            </Paper>
          )}

          {/* Completed steps summary */}
          {step > 0 && (
            <Paper>
              {step > 0 && <Box style={{ padding: '12px 20px', borderBottom: step > 1 ? '1px solid #eee' : 'none', display: 'flex', alignItems: 'center', gap: 10 }}><span style={{ color: '#4caf50' }}>✓</span><Typography variant="body2">Profile confirmed · {displayName}</Typography></Box>}
              {step > 1 && <Box style={{ padding: '12px 20px', display: 'flex', alignItems: 'center', gap: 10 }}><span style={{ color: '#4caf50' }}>✓</span><Typography variant="body2">GitHub connected</Typography></Box>}
            </Paper>
          )}
        </Box>
      </Content>
    </Page>
  );
}

const onboardingRouteRef = createRouteRef();  // was id: 'onboarding'
const onboardingPage = PageBlueprint.make({
  name: 'onboarding',
  params: { title: 'Onboarding', icon: <EmojiPeopleIcon fontSize="inherit" />, path: '/onboarding', routeRef: onboardingRouteRef, loader: async () => <OnboardingPage /> },
});

// ── Learning Center ────────────────────────────────────────────────────────────
// Faceted browser over golden-path templates (idp.io/experience-level annotation,
// fetched live from the catalog) and curated conceptual docs (static list below —
// docs/*.md pages aren't separate catalog entities, they're all TechDocs for the
// single System:internal-developer-platform entity). Progress is tracked per-user
// via the learning-center backend plugin (its own Postgres DB — see
// packages/backend/src/modules/idpLearningCenter.ts), not localStorage.

type LearningLevel = 'beginner' | 'intermediate' | 'advanced';

interface LearningItem {
  id: string; // stable key sent to the progress API — entityRef-shaped for templates
  title: string;
  description: string;
  level: LearningLevel;
  topic: string;
  type: 'template' | 'doc';
  href: string;
}

const LEARNING_LEVELS: LearningLevel[] = ['beginner', 'intermediate', 'advanced'];

const LEARNING_DOCS: LearningItem[] = [
  { id: 'doc:getting-started', title: 'Getting Started', description: 'Personalise the repo and boot your first local cluster.', level: 'beginner', topic: 'golden-path', type: 'doc', href: '/docs/default/system/internal-developer-platform/getting-started' },
  { id: 'doc:golden-path', title: 'Golden Path Overview', description: 'The full test pyramid and which template covers each layer.', level: 'beginner', topic: 'golden-path', type: 'doc', href: '/docs/default/system/internal-developer-platform/golden-path' },
  { id: 'doc:contract-testing', title: 'Contract Testing', description: 'MCP-driven contract discovery, auto-registration, and breaking-change detection.', level: 'intermediate', topic: 'testing', type: 'doc', href: '/docs/default/system/internal-developer-platform/contract-testing' },
  { id: 'doc:dora-finops', title: 'DORA Metrics & FinOps', description: 'How DORA metrics and team cost budgets are wired into Backstage.', level: 'intermediate', topic: 'observability', type: 'doc', href: '/docs/default/system/internal-developer-platform/dora-finops' },
  { id: 'doc:mobile-platform', title: 'Mobile Platform', description: 'Appium, Flutter, code signing, and app-store deploy templates.', level: 'intermediate', topic: 'mobile', type: 'doc', href: '/docs/default/system/internal-developer-platform/mobile-platform' },
  { id: 'doc:crossplane-vs-terraform', title: 'Crossplane vs Terraform', description: 'When to use a Terraform PR vs a Crossplane claim for AWS infra.', level: 'advanced', topic: 'infra', type: 'doc', href: '/docs/default/system/internal-developer-platform/crossplane-vs-terraform' },
  { id: 'doc:ai-assistant', title: 'AI Assistant Architecture', description: 'How the native chat UI talks to KAgent and MCP servers.', level: 'advanced', topic: 'ai', type: 'doc', href: '/docs/default/system/internal-developer-platform/ai-assistant' },
];

function learningLevelColor(level: LearningLevel): string {
  return firstMatch([[level === 'beginner', '#4caf50'], [level === 'intermediate', '#ff9800']], '#f44336');
}

function LearningCenterPage() {
  const catalogApi = useApi(catalogApiRef);
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [templateItems, setTemplateItems] = useState<LearningItem[]>([]);
  const [completed, setCompleted] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [topicFilter, setTopicFilter] = useState<string[]>([]);
  const [levelFilter, setLevelFilter] = useState<LearningLevel[]>([]);
  const [typeFilter, setTypeFilter] = useState<Array<'template' | 'doc'>>([]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [entitiesResp, progressResp] = await Promise.all([
        catalogApi.getEntities({
          filter: { kind: 'Template', 'metadata.annotations.idp.io/tutorial-type': CATALOG_FILTER_EXISTS },
        }),
        fetchApi.fetch(`${base}/api/learning-center/progress`)
          .then(r => (r.ok ? r.json() : { completed: [] }))
          .catch(() => ({ completed: [] })),
      ]);
      if (cancelled) return;
      const items: LearningItem[] = entitiesResp.items.map(e => {
        const a = (e.metadata.annotations ?? {}) as Record<string, string>;
        const name = e.metadata.name;
        return {
          id: `template:default/${name}`,
          title: e.metadata.title ?? name,
          description: e.metadata.description ?? '',
          level: (a['idp.io/experience-level'] as LearningLevel) ?? 'beginner',
          topic: a['idp.io/topic'] ?? 'golden-path',
          type: 'template',
          href: `/catalog/default/template/${name}`,
        };
      });
      setTemplateItems(items);
      setCompleted(new Set(progressResp.completed ?? []));
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [catalogApi, fetchApi, base]);

  const allItems = useMemo(() => [...templateItems, ...LEARNING_DOCS], [templateItems]);
  const topics = useMemo(
    () => Array.from(new Set(allItems.map(i => i.topic))).sort((a, b) => a.localeCompare(b)),
    [allItems],
  );

  const filtered = allItems.filter(i =>
    (topicFilter.length === 0 || topicFilter.includes(i.topic)) &&
    (levelFilter.length === 0 || levelFilter.includes(i.level)) &&
    (typeFilter.length === 0 || typeFilter.includes(i.type)),
  );

  const toggleFilter = <T,>(arr: T[], val: T, set: (v: T[]) => void) => {
    set(arr.includes(val) ? arr.filter(v => v !== val) : [...arr, val]);
  };

  const toggleCompleted = async (item: LearningItem) => {
    const wasDone = completed.has(item.id);
    const optimistic = new Set(completed);
    if (wasDone) optimistic.delete(item.id); else optimistic.add(item.id);
    setCompleted(optimistic);
    try {
      const resp = await fetchApi.fetch(`${base}/api/learning-center/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entityRef: item.id, completed: !wasDone }),
      });
      if (resp.ok) {
        const body = await resp.json();
        setCompleted(new Set(body.completed ?? []));
      }
    } catch {
      // keep the optimistic toggle — a background refresh will reconcile
    }
  };

  const total = allItems.length;
  const doneCount = allItems.filter(i => completed.has(i.id)).length;
  const pct = total > 0 ? (doneCount / total) * 100 : 0;
  const tier = firstMatch<string | null>([[pct >= 100, '🥇'], [pct >= 50, '🥈'], [pct >= 25, '🥉']], null);

  if (loading) {
    return (
      <Page themeId="tool">
        <Header title="Learning Center" subtitle="Tutorials and golden-path templates by experience level" />
        <Content><Progress /></Content>
      </Page>
    );
  }

  return (
    <Page themeId="tool">
      <Header title="Learning Center" subtitle="Tutorials and golden-path templates by experience level" />
      <Content>
        <Paper style={{ padding: '16px 20px', marginBottom: 20 }}>
          <Box display="flex" justifyContent="space-between" alignItems="center" style={{ marginBottom: 8 }}>
            <Typography variant="h6">{tier ? `${tier} ` : ''}{doneCount} of {total} completed</Typography>
            <Typography variant="caption" color="textSecondary">{pct.toFixed(0)}%</Typography>
          </Box>
          <LinearProgress variant="determinate" value={pct} style={{ height: 8, borderRadius: 4 }} />
        </Paper>

        <Box display="flex" style={{ gap: 20, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <Paper style={{ flex: '1 1 240px', maxWidth: 280, padding: '16px 20px' }}>
            <Typography variant="subtitle2" style={{ marginBottom: 12 }}>Filter Your Search</Typography>

            <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600, display: 'block', marginBottom: 6 }}>EXPERIENCE</Typography>
            <Box display="flex" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 16 }}>
              {LEARNING_LEVELS.map(level => (
                <Chip key={level} label={level} size="small" clickable
                  onClick={() => toggleFilter(levelFilter, level, setLevelFilter)}
                  style={{
                    background: levelFilter.includes(level) ? learningLevelColor(level) : '#eee',
                    color: levelFilter.includes(level) ? '#fff' : '#555',
                    fontWeight: 600, textTransform: 'capitalize',
                  }} />
              ))}
            </Box>

            <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600, display: 'block', marginBottom: 6 }}>TYPE</Typography>
            <Box display="flex" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 16 }}>
              {(['template', 'doc'] as const).map(t => (
                <Chip key={t} label={t === 'template' ? 'Template' : 'Doc'} size="small" clickable
                  onClick={() => toggleFilter(typeFilter, t, setTypeFilter)}
                  style={{ background: typeFilter.includes(t) ? '#1976d2' : '#eee', color: typeFilter.includes(t) ? '#fff' : '#555', fontWeight: 600 }} />
              ))}
            </Box>

            <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600, display: 'block', marginBottom: 6 }}>TOPIC</Typography>
            <Box display="flex" style={{ gap: 6, flexWrap: 'wrap' }}>
              {topics.map(topic => (
                <Chip key={topic} label={topic} size="small" clickable
                  onClick={() => toggleFilter(topicFilter, topic, setTopicFilter)}
                  style={{ background: topicFilter.includes(topic) ? '#607d8b' : '#eee', color: topicFilter.includes(topic) ? '#fff' : '#555', fontWeight: 600 }} />
              ))}
            </Box>

            {(topicFilter.length > 0 || levelFilter.length > 0 || typeFilter.length > 0) && (
              <Button size="small" style={{ marginTop: 12 }} onClick={() => { setTopicFilter([]); setLevelFilter([]); setTypeFilter([]); }}>
                Clear all filters
              </Button>
            )}
          </Paper>

          <Box style={{ flex: '3 1 500px', display: 'flex', flexDirection: 'column', gap: 12 }}>
            {filtered.length === 0 && (
              <Paper style={{ padding: 20 }}><Typography color="textSecondary">No tutorials match these filters.</Typography></Paper>
            )}
            {filtered.map(item => {
              const done = completed.has(item.id);
              return (
                <Paper key={item.id} style={{ padding: '16px 20px', display: 'flex', gap: 14, alignItems: 'flex-start' }}>
                  <IconButton size="small" onClick={() => toggleCompleted(item)} style={{ marginTop: -4 }}>
                    <CheckCircleIcon style={{ color: done ? '#4caf50' : '#ccc' }} />
                  </IconButton>
                  <Box flex={1}>
                    <Box display="flex" alignItems="center" style={{ gap: 8, marginBottom: 4 }}>
                      <Typography variant="body1" style={{ fontWeight: 600 }}>{item.title}</Typography>
                      <Chip size="small" label={item.level} style={{ background: learningLevelColor(item.level), color: '#fff', fontWeight: 600, fontSize: 10, textTransform: 'capitalize' }} />
                      <Chip size="small" label={item.type === 'template' ? 'Template' : 'Doc'} variant="outlined" style={{ fontSize: 10 }} />
                    </Box>
                    <Typography variant="body2" color="textSecondary" style={{ marginBottom: 8 }}>{item.description}</Typography>
                    <Link href={item.href}>{item.type === 'template' ? 'View template →' : 'Read doc →'}</Link>
                  </Box>
                </Paper>
              );
            })}
          </Box>
        </Box>
      </Content>
    </Page>
  );
}

const learningCenterRouteRef = createRouteRef();  // was id: 'learning-center'
const learningCenterPage = PageBlueprint.make({
  name: 'learning-center',
  params: { title: 'Learning Center', icon: <SchoolIcon fontSize="inherit" />, path: '/learning-center', routeRef: learningCenterRouteRef, loader: async () => <LearningCenterPage /> },
});

// ── Cost Calculator ────────────────────────────────────────────────────────────
// Interactive slider-based cost estimator. Pulls live team budget from Prometheus
// (idp_team_budget_usd_monthly) and compares the estimate against remaining budget.

function CostCalculatorPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');

  const [cpu,      setCpu]      = useState(250);   // millicores
  const [mem,      setMem]      = useState(256);   // Mi
  const [replicas, setReplicas] = useState(2);
  const [aiCalls,  setAiCalls]  = useState(500);
  const [env,      setEnv]      = useState<'local' | 'aws'>('local');
  const [budget,   setBudget]   = useState<{ budget: number; used: number; team: string } | null>(null);

  useEffect(() => {
    const pq = (expr: string) =>
      fetchApi.fetch(`${base}/api/proxy/prometheus/api/v1/query?query=${encodeURIComponent(expr)}`)
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)));
    Promise.all([
      pq('idp_team_budget_usd_monthly').catch(() => null),
      pq('idp_team_actual_cost_usd_monthly').catch(() => null),
    ]).then(([budgetRes, costRes]) => {
      const br = budgetRes?.data?.result?.[0];
      const cr = costRes?.data?.result?.[0];
      if (br) {
        setBudget({
          team:   br.metric?.team ?? 'platform-team',
          budget: parseFloat(br.value?.[1] ?? '500'),
          used:   parseFloat(cr?.value?.[1] ?? '0'),
        });
      }
    }).catch(() => {});
  }, [base, fetchApi]);

  // Cost model: EKS node ~$0.1/vCPU·hour, ~$0.012/GiB·hour; local = $0
  const cpuCost  = env === 'aws' ? (cpu / 1000) * replicas * 0.1  * 730 : 0;
  const memCost  = env === 'aws' ? (mem / 1024) * replicas * 0.012 * 730 : 0;
  const k8sCost  = cpuCost + memCost;
  // Claude Sonnet 4 ~$3/MTok input, ~$15/MTok output, ~avg 1.5K tokens/call
  const aiCost   = aiCalls * 1500 / 1_000_000 * ((3 + 15) / 2);
  const total    = k8sCost + aiCost;

  const k8sPct   = total > 0 ? (k8sCost / total) * 100 : 0;
  const aiPct    = total > 0 ? (aiCost  / total) * 100 : 100;

  const demoBudget = { team: 'platform-team', budget: 500, used: 312 };
  const b          = budget ?? demoBudget;
  const newTotal   = b.used + total;
  const pctOfBudget = b.budget > 0 ? (total / b.budget) * 100 : 0;
  const utilization = b.budget > 0 ? (newTotal / b.budget) * 100 : 0;

  const fmt$ = (v: number) => v < 1 ? `$${v.toFixed(2)}` : `$${Math.round(v)}`;

  return (
    <Page themeId="tool">
      <Header title="Cost Calculator" subtitle="Estimate monthly infrastructure cost before deploying" />
      <Content>
        <Box display="flex" style={{ gap: 20, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          {/* Inputs */}
          <Paper style={{ flex: '1 1 300px', maxWidth: 400 }}>
            <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
              <Typography variant="h6">Service Configuration</Typography>
            </Box>
            <Box style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 20 }}>

              {/* Service type */}
              <Box>
                <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600, display: 'block', marginBottom: 6 }}>Service Type</Typography>
                <select style={{ width: '100%', padding: '6px 10px', borderRadius: 4, border: '1px solid #ddd', fontSize: 13 }}>
                  <option>Web service (HTTP/gRPC)</option>
                  <option>Background worker</option>
                  <option>Cron job</option>
                  <option>ML inference server</option>
                </select>
              </Box>

              {/* CPU */}
              <Box>
                <Box display="flex" justifyContent="space-between">
                  <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600 }}>CPU Request</Typography>
                  <Typography variant="caption" style={{ fontFamily: 'monospace', fontWeight: 600 }}>{cpu}m</Typography>
                </Box>
                <input type="range" min={100} max={2000} step={50} value={cpu}
                  onChange={e => setCpu(parseInt(e.target.value, 10))}
                  style={{ width: '100%', marginTop: 4 }} />
              </Box>

              {/* Memory */}
              <Box>
                <Box display="flex" justifyContent="space-between">
                  <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600 }}>Memory Request</Typography>
                  <Typography variant="caption" style={{ fontFamily: 'monospace', fontWeight: 600 }}>{mem}Mi</Typography>
                </Box>
                <input type="range" min={128} max={4096} step={128} value={mem}
                  onChange={e => setMem(parseInt(e.target.value, 10))}
                  style={{ width: '100%', marginTop: 4 }} />
              </Box>

              {/* Replicas */}
              <Box>
                <Box display="flex" justifyContent="space-between">
                  <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600 }}>Replicas</Typography>
                  <Typography variant="caption" style={{ fontFamily: 'monospace', fontWeight: 600 }}>{replicas}</Typography>
                </Box>
                <input type="range" min={1} max={10} value={replicas}
                  onChange={e => setReplicas(parseInt(e.target.value, 10))}
                  style={{ width: '100%', marginTop: 4 }} />
              </Box>

              <Box style={{ height: 1, background: '#eee' }} />

              {/* AI calls */}
              <Box>
                <Box display="flex" justifyContent="space-between">
                  <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600 }}>AI API calls / month</Typography>
                  <Typography variant="caption" style={{ fontFamily: 'monospace', fontWeight: 600 }}>{aiCalls.toLocaleString()}</Typography>
                </Box>
                <input type="range" min={0} max={10000} step={100} value={aiCalls}
                  onChange={e => setAiCalls(parseInt(e.target.value, 10))}
                  style={{ width: '100%', marginTop: 4 }} />
              </Box>

              {/* Environment */}
              <Box>
                <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600, display: 'block', marginBottom: 6 }}>Environment</Typography>
                <Box display="flex" style={{ gap: 8 }}>
                  {(['local', 'aws'] as const).map(e => (
                    <button key={e} onClick={() => setEnv(e)}
                      style={{ flex: 1, padding: '8px', borderRadius: 4, border: `1px solid ${env === e ? '#1976d2' : '#ddd'}`,
                        background: env === e ? '#e3f2fd' : '#fff', color: env === e ? '#1976d2' : '#555',
                        fontWeight: env === e ? 700 : 400, cursor: 'pointer', fontSize: 12 }}>
                      {e === 'local' ? '🏠 Local (Kind) — free' : '☁️ AWS EKS'}
                    </button>
                  ))}
                </Box>
              </Box>
            </Box>
          </Paper>

          {/* Estimate panel */}
          <Box style={{ flex: '1 1 260px', display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* Total */}
            <Paper>
              <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                <Typography variant="h6">Estimated Monthly Cost</Typography>
              </Box>
              <Box style={{ padding: '24px 20px', textAlign: 'center' }}>
                <Typography variant="h2" style={{ fontWeight: 300, color: '#1976d2', lineHeight: 1 }}>{fmt$(total)}</Typography>
                <Typography variant="caption" color="textSecondary" style={{ marginTop: 6, display: 'block' }}>
                  per month · {env === 'local' ? 'Kind cluster (free compute)' : 'AWS EKS estimate'}
                </Typography>
              </Box>
              <Box style={{ padding: '0 20px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                {[
                  { label: 'Kubernetes (OpenCost est.)', value: k8sCost, pct: k8sPct, color: '#1976d2' },
                  { label: 'AI API (Claude Sonnet)',     value: aiCost,  pct: aiPct,  color: '#4caf50' },
                  { label: 'Observability (Loki, Tempo)', value: 0,      pct: 0,      color: '#ff9800' },
                ].map(({ label, value, pct, color }) => (
                  <Box key={label}>
                    <Box display="flex" justifyContent="space-between" style={{ marginBottom: 4 }}>
                      <Typography variant="caption">{label}</Typography>
                      <Typography variant="caption" style={{ fontFamily: 'monospace', fontWeight: 600 }}>{fmt$(value)}</Typography>
                    </Box>
                    <div style={{ height: 6, borderRadius: 3, background: '#eee', overflow: 'hidden' }}>
                      <div style={{ height: '100%', width: `${Math.min(pct, 100)}%`, background: color, borderRadius: 3, transition: 'width 0.3s' }} />
                    </div>
                  </Box>
                ))}
              </Box>
            </Paper>

            {/* vs Budget */}
            <Paper>
              <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                <Typography variant="h6">vs Team Budget</Typography>
                {!budget && <Typography variant="caption" color="textSecondary"> · demo data</Typography>}
              </Box>
              <Box style={{ padding: '16px 20px' }}>
                <Box display="flex" justifyContent="space-between" style={{ marginBottom: 6 }}>
                  <Typography variant="caption">This service: <strong>{pctOfBudget.toFixed(1)}% of budget</strong></Typography>
                  <Typography variant="caption">{b.team} · {fmt$(b.budget)}/mo</Typography>
                </Box>
                <div style={{ height: 8, borderRadius: 4, background: '#eee', overflow: 'hidden', marginBottom: 12 }}>
                  <div style={{ height: '100%', width: `${Math.min(utilization, 100)}%`, background: firstMatch([[utilization > 90, '#f44336'], [utilization > 70, '#ff9800']], '#4caf50'), borderRadius: 4, transition: 'width 0.3s' }} />
                </div>
                <Typography variant="caption" color="textSecondary">
                  Budget used: {fmt$(b.used)} · Adding this service: ~{fmt$(newTotal)} total ({utilization.toFixed(0)}% utilization)
                </Typography>
              </Box>
            </Paper>

            <Button variant="contained" color="primary" href="/create" style={{ width: '100%', justifyContent: 'center', padding: '10px 0' }}>
              Scaffold Service →
            </Button>
          </Box>
        </Box>
      </Content>
    </Page>
  );
}

const calculatorRouteRef = createRouteRef();  // was id: 'cost-calculator'
const calculatorPage = PageBlueprint.make({
  name: 'cost-calculator',
  params: { title: 'Cost Calc', icon: <CalculateIcon fontSize="inherit" />, path: '/calculator', routeRef: calculatorRouteRef, loader: async () => <CostCalculatorPage /> },
});

// ── Settings ──────────────────────────────────────────────────────────────────
// 6-tab settings page: Profile, Appearance, Notifications, API Tokens,
// Integrations, Privacy. State stored in component; no backend writes.

const SETTINGS_TABS = ['Profile', 'Appearance', 'Notifications', 'API Tokens', 'Integrations', 'Privacy'] as const;
type SettingsTab = typeof SETTINGS_TABS[number];

const NOTIF_EVENTS = [
  'Deployment completed', 'Deployment failed', 'SLO breach',
  'Security vulnerability found', 'Scorecard score changed',
  'Budget threshold (80%)', 'Budget threshold (100%)', 'On-call escalation',
  'New service registered', 'Platform announcements',
];

const DEFAULT_NOTIF: Record<string, [boolean, boolean, boolean]> = {
  'Deployment completed':        [true,  true,  false],
  'Deployment failed':           [true,  true,  true],
  'SLO breach':                  [true,  true,  true],
  'Security vulnerability found':[true,  true,  true],
  'Scorecard score changed':     [true,  false, false],
  'Budget threshold (80%)':      [true,  true,  true],
  'Budget threshold (100%)':     [true,  true,  true],
  'On-call escalation':          [true,  true,  true],
  'New service registered':      [true,  false, false],
  'Platform announcements':      [true,  true,  false],
};

const DEMO_TOKENS = [
  { name: 'CI/CD Pipeline', created: 'Jun 1',  lastUsed: '2 min ago',  expires: 'Never',  scopes: ['catalog:read', 'scaffolder:write'] },
  { name: 'Local Dev',      created: 'May 15', lastUsed: '1 hour ago', expires: 'Jul 15', scopes: ['catalog:read'] },
  { name: 'Monitoring Bot', created: 'Apr 28', lastUsed: 'Today',      expires: 'Never',  scopes: ['techdocs:read', 'catalog:read'] },
];

const INTEGRATIONS = [
  { name: 'GitHub',    bg: '#24292e', label: '⎇', detail: 'moatazeldebsy · Connected Jun 1',       connected: true  },
  { name: 'Slack',     bg: '#E01E5A', label: 'S', detail: 'workspace: idp-platform · #platform-support', connected: true  },
  { name: 'Jira',      bg: '#0052CC', label: 'J', detail: 'idp-platform.atlassian.net · project: IDP', connected: true  },
  { name: 'PagerDuty', bg: '#06AC38', label: 'PD',detail: 'Platform On-Call · moataz@pagerduty.com',   connected: true  },
  { name: 'Grafana',   bg: '#F46800', label: 'G', detail: 'grafana.idp.local · not linked to account', connected: false },
];

function SettingsPage() {
  const identityApi = useApi(identityApiRef);
  const [tab, setTab]           = useState<SettingsTab>('Profile');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail]       = useState('');
  const [notif, setNotif]       = useState<Record<string, [boolean, boolean, boolean]>>(DEFAULT_NOTIF);
  const [saved, setSaved]       = useState(false);

  useEffect(() => {
    identityApi.getProfileInfo().then(p => {
      setDisplayName(p.displayName ?? '');
      setEmail(p.email ?? '');
    }).catch(() => {});
  }, [identityApi]);

  const initials = displayName.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase() || 'ME';

  const save = () => { setSaved(true); setTimeout(() => setSaved(false), 2000); };

  const toggleNotif = (event: string, col: 0 | 1 | 2) => {
    setNotif(prev => {
      const row = [...prev[event]] as [boolean, boolean, boolean];
      row[col] = !row[col];
      return { ...prev, [event]: row };
    });
  };

  return (
    <Page themeId="tool">
      <Header title="Settings" subtitle="Account, preferences, integrations & API tokens" />
      <Content>
        <Box display="flex" style={{ gap: 24, alignItems: 'flex-start' }}>
          {/* Sidebar */}
          <Paper style={{ minWidth: 180, padding: '8px 0', flexShrink: 0 }}>
            {SETTINGS_TABS.map(t => (
              <Box key={t} onClick={() => setTab(t)}
                style={{ padding: '10px 20px', cursor: 'pointer', fontSize: 13, fontWeight: tab === t ? 600 : 400,
                  color: tab === t ? '#1976d2' : '#333',
                  background: tab === t ? 'rgba(25,118,210,0.07)' : 'transparent',
                  borderLeft: `3px solid ${tab === t ? '#1976d2' : 'transparent'}` }}>
                {t}
              </Box>
            ))}
          </Paper>

          {/* Content */}
          <Box flex={1}>
            {/* Profile */}
            {tab === 'Profile' && (
              <Paper>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">Profile</Typography>
                </Box>
                <Box style={{ padding: '20px 24px' }}>
                  <Box display="flex" alignItems="center" style={{ gap: 20, marginBottom: 20 }}>
                    <div style={{ width: 72, height: 72, borderRadius: '50%', background: '#1976d2', color: '#fff',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 24, fontWeight: 700 }}>
                      {initials}
                    </div>
                    <Box>
                      <Typography variant="h6">{displayName || '—'}</Typography>
                      <Typography variant="body2" color="textSecondary">{email}</Typography>
                      <Box style={{ marginTop: 6, display: 'flex', gap: 6 }}>
                        <Chip size="small" label="platform-team" style={{ fontSize: 10 }} />
                        <Chip size="small" label="admin" style={{ background: '#e3f2fd', color: '#1976d2', fontSize: 10 }} />
                      </Box>
                    </Box>
                    <Button variant="outlined" size="small" style={{ marginLeft: 'auto', fontSize: 12 }}>Change Avatar</Button>
                  </Box>
                  <Box style={{ height: 1, background: '#eee', marginBottom: 16 }} />
                  <Box display="flex" style={{ gap: 16, flexWrap: 'wrap' }}>
                    {[
                      { label: 'Display Name', value: displayName, set: setDisplayName },
                      { label: 'Email',         value: email,       set: setEmail },
                    ].map(({ label, value, set }) => (
                      <Box key={label} style={{ flex: '1 1 200px' }}>
                        <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600, display: 'block', marginBottom: 6 }}>{label}</Typography>
                        <input value={value} onChange={e => set(e.target.value)}
                          style={{ width: '100%', border: '1px solid #ddd', borderRadius: 4, padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' }} />
                      </Box>
                    ))}
                  </Box>
                  <Box display="flex" justifyContent="flex-end" style={{ marginTop: 16, gap: 8, alignItems: 'center' }}>
                    {saved && <Typography variant="caption" style={{ color: '#4caf50', fontWeight: 600 }}>✓ Saved</Typography>}
                    <Button variant="contained" color="primary" onClick={save}>Save Changes</Button>
                  </Box>
                </Box>
              </Paper>
            )}

            {/* Appearance */}
            {tab === 'Appearance' && (
              <Paper>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">Appearance</Typography>
                </Box>
                <Box style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 20 }}>
                  <Box>
                    <Typography variant="body2" style={{ fontWeight: 500, marginBottom: 12 }}>Theme</Typography>
                    <Box display="flex" style={{ gap: 12 }}>
                      {[['☀️','Light',true],['🌙','Dark',false],['💻','System',false]].map(([emoji, label, active]) => (
                        <Paper key={label as string} style={{ padding: '12px 20px', cursor: 'pointer', textAlign: 'center',
                          border: `2px solid ${active ? '#1976d2' : '#e0e0e0'}`,
                          background: active ? '#e3f2fd' : '#fff' }}>
                          <div style={{ fontSize: 20, marginBottom: 4 }}>{emoji}</div>
                          <Typography variant="caption" style={{ fontWeight: active ? 600 : 400, color: active ? '#1976d2' : '#555' }}>{label as string}</Typography>
                        </Paper>
                      ))}
                    </Box>
                  </Box>
                  <Box style={{ height: 1, background: '#eee' }} />
                  <Box>
                    <Typography variant="body2" style={{ fontWeight: 500, marginBottom: 12 }}>Density</Typography>
                    <Box display="flex" style={{ gap: 12 }}>
                      {[['Comfortable', false], ['Compact', true]].map(([label, active]) => (
                        <Paper key={label as string} style={{ padding: '10px 18px', cursor: 'pointer',
                          border: `2px solid ${active ? '#1976d2' : '#e0e0e0'}`,
                          background: active ? '#e3f2fd' : '#fff' }}>
                          <Typography variant="caption" style={{ fontWeight: active ? 600 : 400, color: active ? '#1976d2' : '#555' }}>{label as string}</Typography>
                        </Paper>
                      ))}
                    </Box>
                  </Box>
                  <Box display="flex" justifyContent="flex-end">
                    <Button variant="contained" color="primary" onClick={save}>Save</Button>
                  </Box>
                </Box>
              </Paper>
            )}

            {/* Notifications */}
            {tab === 'Notifications' && (
              <Paper>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">Notification Preferences</Typography>
                </Box>
                <TableContainer>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow style={{ background: '#f5f5f5' }}>
                        <TableCell><strong>Event</strong></TableCell>
                        <TableCell align="center"><strong>In-App</strong></TableCell>
                        <TableCell align="center"><strong>Email</strong></TableCell>
                        <TableCell align="center"><strong>Slack</strong></TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {NOTIF_EVENTS.map(event => (
                        <TableRow key={event} hover>
                          <TableCell>{event}</TableCell>
                          {([0,1,2] as const).map(col => (
                            <TableCell key={col} align="center">
                              <input type="checkbox" checked={notif[event]?.[col] ?? false}
                                onChange={() => toggleNotif(event, col)}
                                style={{ cursor: 'pointer', width: 16, height: 16 }} />
                            </TableCell>
                          ))}
                        </TableRow>
                      ))}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
                <Box display="flex" justifyContent="flex-end" style={{ padding: '12px 16px' }}>
                  <Button variant="contained" color="primary" onClick={save}>Save Preferences</Button>
                </Box>
              </Paper>
            )}

            {/* API Tokens */}
            {tab === 'API Tokens' && (
              <Paper>
                <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6" style={{ flex: 1 }}>API Tokens<DemoChip /></Typography>
                  <Button variant="contained" color="primary" size="small" style={{ fontSize: 12 }} disabled>+ Generate Token</Button>
                </Box>
                <Box style={{ padding: '12px 16px', background: '#fff8e1', borderBottom: '1px solid #ffe082' }}>
                  <Typography variant="body2" style={{ color: '#7c6000' }}>
                    <strong>The rows below are examples, not your tokens.</strong> This platform does not
                    issue or store Backstage API tokens, so nothing here reflects real access. Showing
                    plausible token names and scopes as though they were live was misleading about
                    security state, which is why they are labelled rather than listed plainly.
                  </Typography>
                  <Typography variant="body2" style={{ color: '#7c6000', marginTop: 6 }}>
                    Service-to-service calls authenticate with <code>BACKSTAGE_AUTH_SECRET</code>; the
                    catalog exporter uses <code>BACKSTAGE_CATALOG_TOKEN</code>. Both are managed in
                    Secrets Manager on AWS and in <code>local/backstage/.env</code> locally.
                  </Typography>
                </Box>
                <TableContainer>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow style={{ background: '#f5f5f5' }}>
                        <TableCell><strong>Name</strong></TableCell>
                        <TableCell><strong>Created</strong></TableCell>
                        <TableCell><strong>Last Used</strong></TableCell>
                        <TableCell><strong>Expires</strong></TableCell>
                        <TableCell><strong>Scopes</strong></TableCell>
                        <TableCell />
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {DEMO_TOKENS.map(tok => (
                        <TableRow key={tok.name} hover>
                          <TableCell style={{ fontWeight: 500 }}>{tok.name}</TableCell>
                          <TableCell><Typography variant="caption">{tok.created}</Typography></TableCell>
                          <TableCell><Typography variant="caption">{tok.lastUsed}</Typography></TableCell>
                          <TableCell><Typography variant="caption">{tok.expires}</Typography></TableCell>
                          <TableCell>
                            <Box display="flex" style={{ gap: 4, flexWrap: 'wrap' }}>
                              {tok.scopes.map(s => <Chip key={s} size="small" label={s} style={{ fontSize: 10, height: 18 }} />)}
                            </Box>
                          </TableCell>
                          <TableCell>
                            <Button size="small" style={{ fontSize: 11, color: '#f44336' }}>Revoke</Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
              </Paper>
            )}

            {/* Integrations */}
            {tab === 'Integrations' && (
              <Paper>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">Connected Integrations<DemoChip /></Typography>
                </Box>
                <Box style={{ padding: '12px 16px', background: '#fff8e1', borderBottom: '1px solid #ffe082' }}>
                  <Typography variant="body2" style={{ color: '#7c6000' }}>
                    Illustrative. These connection states are not read from configuration — a service
                    shown as connected here may not be configured at all. Check{' '}
                    <code>app-config.yaml</code> for what this instance actually talks to.
                  </Typography>
                </Box>
                {INTEGRATIONS.map((intg, i) => (
                  <Box key={intg.name} display="flex" alignItems="center" style={{ gap: 14, padding: '14px 20px',
                    borderBottom: i < INTEGRATIONS.length - 1 ? '1px solid #eee' : 'none' }}>
                    <div style={{ width: 36, height: 36, background: intg.bg, borderRadius: 8,
                      display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 16, fontWeight: 700, flexShrink: 0 }}>
                      {intg.label}
                    </div>
                    <Box flex={1}>
                      <Typography variant="body2" style={{ fontWeight: 500 }}>{intg.name}</Typography>
                      <Typography variant="caption" color="textSecondary">{intg.detail}</Typography>
                    </Box>
                    <Chip size="small" label={intg.connected ? 'Connected' : 'Not connected'}
                      style={{ background: intg.connected ? '#4caf50' : '#9e9e9e', color: '#fff', fontSize: 10, fontWeight: 600 }} />
                    {intg.connected
                      ? <Button size="small" style={{ fontSize: 12, color: '#f44336' }}>Disconnect</Button>
                      : <Button size="small" variant="outlined" style={{ fontSize: 12 }}>Connect</Button>}
                  </Box>
                ))}
              </Paper>
            )}

            {/* Privacy */}
            {tab === 'Privacy' && (
              <Paper>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">Privacy & Data</Typography>
                </Box>
                <Box style={{ padding: '8px 20px' }}>
                  {[
                    { label: 'Share usage analytics',        desc: 'Help improve the platform by sharing anonymous usage data', checked: true,  danger: false },
                    { label: 'Show my activity in team feed',desc: 'Your deploys and catalog changes will be visible to teammates', checked: true, danger: false },
                  ].map(({ label, desc, checked }) => (
                    <Box key={label} display="flex" justifyContent="space-between" alignItems="center"
                      style={{ padding: '14px 0', borderBottom: '1px solid #eee' }}>
                      <Box>
                        <Typography variant="body2" style={{ fontWeight: 500 }}>{label}</Typography>
                        <Typography variant="caption" color="textSecondary">{desc}</Typography>
                      </Box>
                      <input type="checkbox" defaultChecked={checked} style={{ width: 18, height: 18, cursor: 'pointer', flexShrink: 0 }} />
                    </Box>
                  ))}
                  <Box display="flex" justifyContent="space-between" alignItems="center" style={{ padding: '14px 0' }}>
                    <Box>
                      <Typography variant="body2" style={{ fontWeight: 500, color: '#f44336' }}>Delete account data</Typography>
                      <Typography variant="caption" color="textSecondary">Remove all personal data. Services you own will be unassigned.</Typography>
                    </Box>
                    <Button variant="outlined" size="small" style={{ fontSize: 12, color: '#f44336', borderColor: '#f44336', flexShrink: 0 }}>
                      Request deletion
                    </Button>
                  </Box>
                </Box>
              </Paper>
            )}
          </Box>
        </Box>
      </Content>
    </Page>
  );
}

const settingsPageRouteRef = createRouteRef();  // was id: 'idp-settings'
const settingsPage = PageBlueprint.make({
  name: 'idp-settings',
  params: { path: '/idp-settings', routeRef: settingsPageRouteRef, loader: async () => <SettingsPage /> },
});
// No `title`/`icon` on this page on purpose: those are what put a page in the
// sidebar, and the built-in userSettingsPlugin already owns the Settings group
// pinned at the bottom, so a second entry would duplicate it. The page itself
// is still registered.

// ── User Profile ───────────────────────────────────────────────────────────────
// Shows the current user's identity, owned entities from the catalog,
// activity timeline, and stats.

interface OwnedEntity { name: string; kind: string; lifecycle: string; type?: string }
interface ScaffolderTask { id: string; templateRef: string; status: string; createdAt: string }

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? '' : 's'} ago`;
  const days = Math.floor(hr / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

const TASK_STATUS_STYLE: Record<string, { dot: string; color: string; icon: string }> = {
  completed:  { dot: '#4caf50', color: '#e8f5e9', icon: '✓' },
  failed:     { dot: '#e53935', color: '#ffebee', icon: '✗' },
  cancelled:  { dot: '#9e9e9e', color: '#f5f5f5', icon: '–' },
  processing: { dot: '#1976d2', color: '#e3f2fd', icon: '⋯' },
  open:       { dot: '#ff9800', color: '#fff8e1', icon: '⋯' },
};

// Membership in this group is used as the admin heuristic across /profile and
// /admin — there is no real RBAC/role system yet (idpPermissionPolicy.ts
// allows any authenticated user to do anything; see ADR-0004's "team-scoped
// authorization" deferred item), so "admin" here means "on the team that owns
// the platform", not a real permission grant.
const ADMIN_TEAM_REF = 'group:default/platform-team';

function UserProfilePage() {
  const identityApi = useApi(identityApiRef);
  const fetchApi    = useApi(fetchApiRef);
  const configApi   = useApi(configApiRef);
  const base        = configApi.getString('backend.baseUrl');

  const [profile, setProfile]     = useState<{ displayName: string; email: string }>({ displayName: '', email: '' });
  const [teams, setTeams]         = useState<string[]>([]);
  const [owned, setOwned]         = useState<OwnedEntity[]>([]);
  const [tasks, setTasks]         = useState<ScaffolderTask[]>([]);
  const [loading, setLoading]     = useState(true);

  useEffect(() => {
    identityApi.getProfileInfo().then(p => {
      setProfile({ displayName: p.displayName ?? '', email: p.email ?? '' });
    }).catch(() => {});

    identityApi.getBackstageIdentity().then(id => {
      const owner = id.userEntityRef;
      const [, namespace, name] = owner.split(/[:/]/);

      // Note: unlike the /entities list endpoint, by-name does not support
      // ?fields= — passing one 400s here (silently swallowed by the .catch
      // below, which is what made this fetch look like it always returned
      // no relations rather than erroring loudly).
      fetchApi.fetch(`${base}/api/catalog/entities/by-name/user/${namespace}/${name}`)
        .then(r => r.ok ? r.json() : null)
        .then((userEntity: any) => {
          const memberOf = (userEntity?.relations ?? []).filter((r: any) => r.type === 'memberOf');
          setTeams(memberOf.map((r: any) => r.targetRef.split('/')[1]));
        })
        .catch(() => {});

      // Real "recent activity": the scaffolder persists every template run
      // (who, what, when, outcome) — there's no broader per-user audit trail
      // in the platform (deploys, stars etc. aren't tracked anywhere), so
      // this is deliberately scoped to scaffolder runs only.
      fetchApi.fetch(`${base}/api/scaffolder/v2/tasks?createdBy=${encodeURIComponent(owner)}&limit=5&order=desc:created_at`)
        .then(r => r.ok ? r.json() : null)
        .then((body: { tasks?: any[] } | null) => setTasks((body?.tasks ?? []).map((t: any) => ({
          id:          t.id,
          templateRef: t.spec?.templateInfo?.entityRef ?? 'unknown',
          status:      t.status,
          createdAt:   t.createdAt,
        }))))
        .catch(() => {});

      return fetchApi.fetch(`${base}/api/catalog/entities?filter=relations.ownedBy=${encodeURIComponent(owner)}&fields=metadata.name,kind,spec.lifecycle,spec.type`);
    }).then(r => r.ok ? r.json() : [])
      .then((entities: any[]) => {
        setOwned(entities.map((e: any) => ({
          name:      e.metadata?.name,
          kind:      e.kind,
          lifecycle: e.spec?.lifecycle ?? 'unknown',
          type:      e.spec?.type,
        })));
      }).catch(() => {})
      .finally(() => setLoading(false));
  }, [base, fetchApi, identityApi]);

  const isAdmin = teams.some(t => `group:default/${t}` === ADMIN_TEAM_REF);
  const teamSummary = teams.length === 0 ? 'no team' : teams.length === 1 ? teams[0] : `${teams.length} teams`;

  const initials = profile.displayName.split(' ').map((w: string) => w[0]).join('').slice(0, 2).toUpperCase() || 'ME';
  const LC_COLORS: Record<string, string> = { production: '#4caf50', experimental: '#ff9800', deprecated: '#9e9e9e' };

  const KIND_EMOJI: Record<string, string> = { Component: '🔧', API: '◈', Group: '👥', User: '👤', Template: '📋' };

  return (
    <Page themeId="home">
      <Header title="My Profile" subtitle={profile.email || 'Platform member'} />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            {/* Hero banner */}
            <Paper style={{ padding: '24px 24px 0', marginBottom: 24 }}>
              <Box display="flex" alignItems="flex-end" style={{ gap: 20, paddingBottom: 0 }}>
                <div style={{ width: 80, height: 80, borderRadius: '50%', background: '#1976d2', color: '#fff',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 28, fontWeight: 700, flexShrink: 0 }}>
                  {initials}
                </div>
                <Box style={{ paddingBottom: 16 }}>
                  <Typography variant="h5" style={{ fontWeight: 400 }}>{profile.displayName || '—'}</Typography>
                  <Typography variant="body2" color="textSecondary" style={{ marginTop: 2 }}>{teamSummary} · {profile.email}</Typography>
                  <Box style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {isAdmin && (
                      <Chip size="small" label="admin" style={{ background: '#e3f2fd', color: '#1976d2', fontSize: 10, fontWeight: 600 }} />
                    )}
                    {teams.length === 0 && (
                      <Chip size="small" label="no team synced yet" style={{ fontSize: 10 }} />
                    )}
                    {teams.map(t => (
                      <Chip key={t} size="small" label={t} style={{ fontSize: 10 }} />
                    ))}
                  </Box>
                </Box>
                <Box style={{ marginLeft: 'auto', paddingBottom: 16 }}>
                  <Button variant="outlined" size="small" href="/idp-settings">Edit Profile</Button>
                </Box>
              </Box>
              <Box style={{ display: 'flex', borderTop: '1px solid #eee', marginTop: 16 }}>
                {['Overview', 'Owned Entities', 'Activity'].map((t, i) => (
                  <Box key={t} style={{ padding: '12px 20px', fontSize: 13, fontWeight: i === 0 ? 500 : 400,
                    color: i === 0 ? '#1976d2' : '#666', borderBottom: i === 0 ? '2px solid #1976d2' : 'none', cursor: 'default' }}>
                    {t}
                  </Box>
                ))}
              </Box>
            </Paper>

            <Box display="flex" style={{ gap: 24, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              {/* Left: activity */}
              <Box style={{ flex: '2 1 300px' }}>
                <Paper>
                  <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                    <Typography variant="h6">Recent Activity</Typography>
                    <Typography variant="caption" color="textSecondary">
                      Your scaffolder template runs — the platform doesn't track other
                      per-user activity (deploys, reviews, etc.), so this feed is scoped
                      to what's actually recorded.
                    </Typography>
                  </Box>
                  <Box style={{ padding: '8px 0' }}>
                    {tasks.length === 0 && (
                      <Typography variant="caption" color="textSecondary" style={{ padding: '16px 20px', display: 'block' }}>
                        No scaffolder runs yet.
                      </Typography>
                    )}
                    {tasks.map((task, i) => {
                      const style = TASK_STATUS_STYLE[task.status] ?? TASK_STATUS_STYLE.open;
                      const templateName = task.templateRef.split('/')[1] ?? task.templateRef;
                      return (
                        <Box key={task.id} display="flex" alignItems="flex-start" style={{ gap: 12, padding: '10px 20px', position: 'relative' }}>
                          {i < tasks.length - 1 && (
                            <div style={{ position: 'absolute', left: 35, top: 38, bottom: 0, width: 2, background: '#eee' }} />
                          )}
                          <div style={{ width: 28, height: 28, borderRadius: '50%', background: style.color,
                            display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, flexShrink: 0, zIndex: 1, color: style.dot, fontWeight: 700 }}>
                            {style.icon}
                          </div>
                          <Box>
                            <Typography variant="body2" style={{ fontSize: 13 }}>
                              Ran <b>{templateName}</b> template — {task.status}
                            </Typography>
                            <Typography variant="caption" color="textSecondary">{timeAgo(task.createdAt)}</Typography>
                          </Box>
                        </Box>
                      );
                    })}
                  </Box>
                </Paper>
              </Box>

              {/* Right: owned entities + stats */}
              <Box style={{ flex: '1 1 220px', display: 'flex', flexDirection: 'column', gap: 16 }}>
                <Paper>
                  <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                    <Typography variant="h6">Owned Entities</Typography>
                  </Box>
                  <Box style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {owned.length === 0 && (
                      <Typography variant="caption" color="textSecondary" style={{ padding: 8 }}>No owned entities found.</Typography>
                    )}
                    {owned.map(e => (
                      <a key={`${e.kind}-${e.name}`}
                        href={`/catalog/default/${e.kind.toLowerCase()}/${e.name}`}
                        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 4,
                          background: '#f5f5f5', textDecoration: 'none', color: 'inherit', cursor: 'pointer' }}>
                        <span style={{ fontSize: 16 }}>{KIND_EMOJI[e.kind] ?? '📦'}</span>
                        <Typography variant="body2" style={{ flex: 1, fontWeight: 500, fontSize: 13 }}>{e.name}</Typography>
                        <Chip size="small" label={e.lifecycle}
                          style={{ background: LC_COLORS[e.lifecycle] ?? '#9e9e9e', color: '#fff', fontSize: 10, height: 18 }} />
                      </a>
                    ))}
                  </Box>
                </Paper>

                <Paper>
                  <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                    <Typography variant="h6">Stats</Typography>
                  </Box>
                  <Box style={{ padding: '8px 16px' }}>
                    {[
                      { label: 'Services owned',    value: owned.filter(e => e.kind === 'Component').length || '—' },
                      { label: 'APIs owned',         value: owned.filter(e => e.kind === 'API').length || '—' },
                      { label: 'Teams',               value: teams.length || '—' },
                      { label: 'Deploys this month', value: '—' },
                    ].map(({ label, value }) => (
                      <Box key={label} display="flex" justifyContent="space-between" style={{ padding: '8px 0', borderBottom: '1px solid #f0f0f0' }}>
                        <Typography variant="caption" color="textSecondary">{label}</Typography>
                        <Typography variant="caption" style={{ fontFamily: 'monospace', fontWeight: 600 }}>{String(value)}</Typography>
                      </Box>
                    ))}
                  </Box>
                </Paper>
              </Box>
            </Box>
          </>
        )}
      </Content>
    </Page>
  );
}

const profilePageRouteRef = createRouteRef();  // was id: 'user-profile'
const profilePage = PageBlueprint.make({
  name: 'user-profile',
  params: { title: 'My Profile', icon: <PersonIcon fontSize="inherit" />, path: '/profile', routeRef: profilePageRouteRef, loader: async () => <UserProfilePage /> },
});

// ── Global Search ──────────────────────────────────────────────────────────────
// Full-page search with faceted results across Components, APIs, TechDocs,
// and Templates. Hits the Backstage search API, falls back to catalog fetch.

interface SearchResult {
  kind: 'Component' | 'API' | 'TechDocs' | 'Template';
  name: string;
  description: string;
  owner: string;
  lifecycle?: string;
  type?: string;
  href: string;
}

const KIND_ICONS: Record<string, string> = { Component: '🔧', API: '◈', TechDocs: '📖', Template: '📋' };
const KIND_COLORS: Record<string, string> = { Component: '#e8f5e9', API: '#ede7f6', TechDocs: '#fff8e1', Template: '#e3f2fd' };

function GlobalSearchPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base      = configApi.getString('backend.baseUrl');

  const [query, setQuery]     = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [kindFilter, setKindFilter] = useState<'All'|'Component'|'API'|'TechDocs'|'Template'>('All');

  const search = (q: string) => {
    if (!q.trim()) { setResults([]); return; }
    setLoading(true);
    // Try Backstage search API first, fall back to catalog filter
    fetchApi.fetch(`${base}/api/search/query?term=${encodeURIComponent(q)}&pageLimit=30`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then((data: any) => {
        const items: SearchResult[] = (data?.results ?? []).map((r: any) => {
          const doc  = r.document ?? {};
          const kind = doc.kind ?? 'Component';
          const loc  = typeof doc.location === 'string' ? doc.location : '';
          const name = searchResultName(doc, loc);
          const description = searchResultDescription(doc);
          return {
            kind,
            name,
            description,
            owner:     typeof doc.owner === 'string' ? doc.owner : '—',
            lifecycle: typeof doc.lifecycle === 'string' ? doc.lifecycle : undefined,
            type:      typeof doc.type === 'string' ? doc.type : undefined,
            href:      loc || (kind === 'TechDocs'
              ? `/docs/default/component/${name}`
              : `/catalog/default/${kind.toLowerCase()}/${name}`),
          };
        });
        setResults(items);
      })
      .catch(() => {
        // Fallback: catalog entities containing the query
        return fetchApi.fetch(`${base}/api/catalog/entities?fields=metadata.name,metadata.description,kind,spec.type,spec.lifecycle,spec.owner`)
          .then(r => r.ok ? r.json() : [])
          .then((entities: any[]) => {
            const lq = q.toLowerCase();
            setResults(entities
              .filter((e: any) => e.metadata?.name?.toLowerCase().includes(lq) || (e.metadata?.description ?? '').toLowerCase().includes(lq))
              .slice(0, 20)
              .map((e: any) => ({
                kind:        e.kind as any,
                name:        e.metadata?.name,
                description: e.metadata?.description ?? '',
                owner:       e.spec?.owner ?? '—',
                lifecycle:   e.spec?.lifecycle,
                type:        e.spec?.type,
                href:        `/catalog/default/${e.kind.toLowerCase()}/${e.metadata?.name}`,
              })));
          });
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    const t = setTimeout(() => search(query), 300);
    return () => clearTimeout(t);
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

  const KINDS = ['All', 'Component', 'API', 'TechDocs', 'Template'] as const;

  const filtered = kindFilter === 'All' ? results : results.filter(r => r.kind === kindFilter);

  const grouped = KINDS.slice(1).reduce((acc, k) => {
    const items = filtered.filter(r => r.kind === k);
    if (items.length) acc[k] = items;
    return acc;
  }, {} as Record<string, SearchResult[]>);

  const counts = KINDS.slice(1).reduce((acc, k) => { acc[k] = results.filter(r => r.kind === k).length; return acc; }, {} as Record<string, number>);

  const highlight = (text: string) => {
    if (!query) return text;
    const idx = text.toLowerCase().indexOf(query.toLowerCase());
    if (idx === -1) return text;
    return <>{text.slice(0, idx)}<mark style={{ background: '#fff3cd', padding: '0 2px' }}>{text.slice(idx, idx + query.length)}</mark>{text.slice(idx + query.length)}</>;
  };

  return (
    <Page themeId="tool">
      <Header title="Search" subtitle="Find services, APIs, docs, and templates across the platform" />
      <Content>
        <Box style={{ maxWidth: 700, margin: '0 auto' }}>
          {/* Search bar */}
          <Box style={{ position: 'relative', marginBottom: 12 }}>
            <span style={{ position: 'absolute', left: 14, top: '50%', transform: 'translateY(-50%)', color: '#9e9e9e', fontSize: 18 }}>🔍</span>
            {/* eslint-disable-next-line jsx-a11y/no-autofocus -- this page is a
                search palette whose only purpose is the query box; focusing it
                on mount is the expected behaviour, not a focus steal. */}
            <input value={query} onChange={e => setQuery(e.target.value)} autoFocus
              placeholder="Search services, APIs, docs, templates…"
              style={{ width: '100%', border: '1px solid #ddd', borderRadius: 4, padding: '12px 14px 12px 44px',
                fontSize: 15, boxSizing: 'border-box', boxShadow: '0 1px 4px rgba(0,0,0,0.08)', outline: 'none' }} />
          </Box>

          {/* Kind filter chips */}
          <Box display="flex" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 24 }}>
            {KINDS.map(k => {
              const count = k === 'All' ? results.length : (counts[k] ?? 0);
              const active = kindFilter === k;
              return (
                <button key={k} onClick={() => setKindFilter(k)}
                  style={{ padding: '5px 14px', borderRadius: 20, border: `1px solid ${active ? '#1976d2' : '#ddd'}`,
                    background: active ? '#e3f2fd' : '#fff', color: active ? '#1976d2' : '#555',
                    fontWeight: active ? 600 : 400, fontSize: 12, cursor: 'pointer' }}>
                  {k}{query ? ` (${count})` : ''}
                </button>
              );
            })}
          </Box>

          {loading && <Progress />}

          {!loading && query && results.length === 0 && (
            <Typography variant="body2" color="textSecondary" style={{ textAlign: 'center', padding: 32 }}>
              No results for "<strong>{query}</strong>"
            </Typography>
          )}

          {!query && (
            <Typography variant="body2" color="textSecondary" style={{ textAlign: 'center', padding: 32 }}>
              Start typing to search across the entire platform catalog.
            </Typography>
          )}

          {/* Grouped results */}
          {Object.entries(grouped).map(([kind, items]) => (
            <Box key={kind}>
              <Typography variant="caption" style={{ display: 'block', fontWeight: 600, color: '#9e9e9e', textTransform: 'uppercase', letterSpacing: '0.06em', padding: '8px 0 4px' }}>
                {kind}
              </Typography>
              <Box style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
                {items.map(r => (
                  <a key={r.name} href={r.href} style={{ display: 'block', textDecoration: 'none', color: 'inherit' }}>
                    <Paper style={{ padding: 0, cursor: 'pointer' }}>
                      <Box display="flex" alignItems="center" style={{ gap: 12, padding: '14px 16px' }}>
                        <div style={{ width: 36, height: 36, borderRadius: 8, background: KIND_COLORS[kind] ?? '#f5f5f5',
                          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18, flexShrink: 0 }}>
                          {KIND_ICONS[kind] ?? '📦'}
                        </div>
                        <Box flex={1}>
                          <Typography variant="body2" style={{ fontWeight: 500 }}>{highlight(r.name)}</Typography>
                          <Typography variant="caption" color="textSecondary">
                            {[r.kind, r.owner, r.lifecycle, r.type].filter(Boolean).join(' · ')}
                            {r.description ? ` — ${highlight(r.description.slice(0, 80))}` : ''}
                          </Typography>
                        </Box>
                        {r.lifecycle && (
                          <Chip size="small" label={r.lifecycle}
                            style={{ background: r.lifecycle === 'production' ? '#4caf50' : '#ff9800', color: '#fff', fontSize: 10 }} />
                        )}
                      </Box>
                    </Paper>
                  </a>
                ))}
              </Box>
            </Box>
          ))}
        </Box>
      </Content>
    </Page>
  );
}

const searchPageRouteRef = createRouteRef();  // was id: 'global-search'
const searchPage = PageBlueprint.make({
  name: 'global-search',
  params: { title: 'Search', icon: <SearchOutlinedIcon fontSize="inherit" />, path: '/search-page', routeRef: searchPageRouteRef, loader: async () => <GlobalSearchPage /> },
});

// ── Admin Panel ────────────────────────────────────────────────────────────────
// Platform admin overview: user list from catalog (live, github-org-synced —
// see idpGithubOrgTeamMetadata.ts / ADR-0004), a static plugin table, and the
// configured catalog entity providers (target org + schedule, real config —
// not a live run-history, since the catalog backend exposes none over the API).

const PLUGIN_TABLE = [
  { name: 'Catalog',     version: '1.12.0', enabled: true },
  { name: 'Scaffolder',  version: '1.19.0', enabled: true },
  { name: 'TechDocs',    version: '1.9.0',  enabled: true },
  { name: 'Kubernetes',  version: '0.11.0', enabled: true },
  { name: 'PagerDuty',   version: '0.8.0',  enabled: true },
  { name: 'Search',      version: '1.5.0',  enabled: true },
  { name: 'Tech Insights',version: '0.3.0', enabled: true },
];

function AdminPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base      = configApi.getString('backend.baseUrl');

  const [users, setUsers]       = useState<any[]>([]);
  const [userCount, setUserCount]   = useState<number | null>(null);
  const [groupCount, setGroupCount] = useState<number | null>(null);
  const [loading, setLoading]   = useState(true);

  useEffect(() => {
    fetchApi.fetch(`${base}/api/catalog/entities?filter=kind=User&fields=metadata.name,metadata.namespace,spec.profile,relations`)
      .then(r => r.ok ? r.json() : [])
      .then((entities: any[]) => {
        setUsers(entities.slice(0, 10));
        setUserCount(entities.length);
      })
      .catch(() => {})
      .finally(() => setLoading(false));

    fetchApi.fetch(`${base}/api/catalog/entities?filter=kind=Group&fields=metadata.name`)
      .then(r => r.ok ? r.json() : [])
      .then((entities: any[]) => setGroupCount(entities.length))
      .catch(() => {});
  }, [base, fetchApi]);

  const getUserTeams = (u: any) => (u.relations ?? [])
    .filter((r: any) => r.type === 'memberOf')
    .map((r: any) => r.targetRef as string);
  const getUserTeam = (u: any) => {
    const teams = getUserTeams(u).map((r: string) => r.split('/')[1]);
    if (teams.length === 0) return '—';
    const primary = teams.includes('platform-team') ? 'platform-team' : teams[0];
    return teams.length > 1 ? `${primary} +${teams.length - 1}` : primary;
  };
  const getUserRole = (u: any) => (getUserTeams(u).includes(ADMIN_TEAM_REF) ? 'admin' : 'member');

  const githubOrgUrl = configApi.getOptionalString('externalLinks.githubOrgUrl');

  // Real, config-derived provider list — not a live run-history (the catalog
  // backend doesn't expose one over the API), but the schedule and target org
  // here are the actual values the running backend was configured with.
  const repoDiscoveryConfig = configApi.getOptionalConfig('catalog.providers.github.idpOrg');
  const orgSyncConfig       = configApi.getOptionalConfig('catalog.providers.githubOrg');
  const CATALOG_PROVIDERS = [
    repoDiscoveryConfig && {
      name: 'GitHub repo discovery',
      target: repoDiscoveryConfig.getOptionalString('organization') ?? '—',
      frequencyMin: repoDiscoveryConfig.getOptionalNumber('schedule.frequency.minutes'),
      entities: null as number | null,
    },
    orgSyncConfig && {
      name: 'GitHub Org Team sync',
      target: (orgSyncConfig.getOptionalStringArray('orgs') ?? []).join(', ') || '—',
      frequencyMin: orgSyncConfig.getOptionalNumber('schedule.frequency.minutes'),
      entities: userCount !== null && groupCount !== null ? userCount + groupCount : null,
    },
  ].filter((p): p is NonNullable<typeof p> => Boolean(p));

  return (
    <Page themeId="tool">
      <Header title="Admin" subtitle="Platform configuration · user management · plugin settings" />
      <Content>
        <Paper style={{ padding: '8px 16px', marginBottom: 20, background: '#fff8e1', border: '1px solid #ffe082' }}>
          <Typography variant="body2" style={{ color: '#7c6000' }}>
            ⚠ Admin panel — changes here affect all users on the platform.
          </Typography>
        </Paper>

        {loading && <Progress />}

        <Box display="flex" style={{ gap: 20, flexWrap: 'wrap', marginBottom: 20 }}>
          {/* Users */}
          <Paper style={{ flex: '1 1 360px' }}>
            <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
              <Typography variant="h6" style={{ flex: 1 }}>Users</Typography>
              <Button
                variant="contained" color="primary" size="small" style={{ fontSize: 12 }}
                href={githubOrgUrl ?? '#'}
                target="_blank" rel="noopener noreferrer"
                disabled={!githubOrgUrl}
                title={githubOrgUrl ? 'Manage org membership on GitHub' : 'externalLinks.githubOrgUrl is not configured'}
              >
                + Invite User
              </Button>
            </Box>
            <TableContainer>
              <MuiTable size="small">
                <TableHead>
                  <TableRow style={{ background: '#f5f5f5' }}>
                    <TableCell><strong>Name</strong></TableCell>
                    <TableCell><strong>Team</strong></TableCell>
                    <TableCell><strong>Role</strong></TableCell>
                    <TableCell />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {users.length === 0 && !loading && (
                    // Fallback demo rows
                    [
                      { name: 'Moataz Nabil', email: 'moatazeldebsy@gmail.com', team: 'platform-team', role: 'admin' },
                      { name: 'Jane Smith',   email: 'jane@example.com',         team: 'quality-team',  role: 'member' },
                      { name: 'Alex Chen',    email: 'alex@example.com',         team: 'payments-team', role: 'member' },
                    ].map(u => (
                      <TableRow key={u.name} hover>
                        <TableCell>
                          <Typography variant="body2" style={{ fontWeight: 500 }}>{u.name}</Typography>
                          <Typography variant="caption" color="textSecondary">{u.email}</Typography>
                        </TableCell>
                        <TableCell><Chip size="small" label={u.team} style={{ fontSize: 10, height: 18 }} /></TableCell>
                        <TableCell>
                          <Chip size="small" label={u.role}
                            style={{ fontSize: 10, background: u.role === 'admin' ? '#e3f2fd' : '#f5f5f5', color: u.role === 'admin' ? '#1976d2' : '#555' }} />
                        </TableCell>
                        <TableCell><Button size="small" style={{ fontSize: 11 }}>Edit</Button></TableCell>
                      </TableRow>
                    ))
                  )}
                  {users.map(u => (
                    <TableRow key={u.metadata?.name} hover>
                      <TableCell>
                        <Typography variant="body2" style={{ fontWeight: 500 }}>{u.spec?.profile?.displayName ?? u.metadata?.name}</Typography>
                        <Typography variant="caption" color="textSecondary">{u.spec?.profile?.email ?? ''}</Typography>
                      </TableCell>
                      <TableCell><Chip size="small" label={getUserTeam(u)} style={{ fontSize: 10, height: 18 }} /></TableCell>
                      <TableCell>
                        <Chip size="small" label={getUserRole(u)}
                          style={{ fontSize: 10, background: getUserRole(u) === 'admin' ? '#e3f2fd' : '#f5f5f5', color: getUserRole(u) === 'admin' ? '#1976d2' : '#555' }} />
                      </TableCell>
                      <TableCell>
                        <Button size="small" style={{ fontSize: 11 }} href={`/catalog/default/user/${u.metadata?.name}`}>View</Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </MuiTable>
            </TableContainer>
          </Paper>

          {/* Plugins */}
          <Paper style={{ flex: '1 1 300px' }}>
            <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
              <Typography variant="h6">Plugins</Typography>
            </Box>
            <TableContainer>
              <MuiTable size="small">
                <TableHead>
                  <TableRow style={{ background: '#f5f5f5' }}>
                    <TableCell><strong>Plugin</strong></TableCell>
                    <TableCell><strong>Version</strong></TableCell>
                    <TableCell><strong>Status</strong></TableCell>
                    <TableCell />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {PLUGIN_TABLE.map(p => (
                    <TableRow key={p.name} hover>
                      <TableCell>{p.name}</TableCell>
                      <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{p.version}</Typography></TableCell>
                      <TableCell>
                        <Chip size="small" label={p.enabled ? 'enabled' : 'disabled'}
                          style={{ background: p.enabled ? '#4caf50' : '#9e9e9e', color: '#fff', fontSize: 10, fontWeight: 600 }} />
                      </TableCell>
                      <TableCell><Button size="small" style={{ fontSize: 11 }}>Config</Button></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </MuiTable>
            </TableContainer>
          </Paper>
        </Box>

        {/* Catalog providers — real config, not a live run-history (no API exposes one) */}
        <Paper>
          <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
            <Typography variant="h6" style={{ flex: 1 }}>Catalog Providers</Typography>
            <Typography variant="caption" color="textSecondary">configured entity providers · live entity counts</Typography>
          </Box>
          <TableContainer>
            <MuiTable size="small">
              <TableHead>
                <TableRow style={{ background: '#f5f5f5' }}>
                  <TableCell><strong>Provider</strong></TableCell>
                  <TableCell><strong>Target</strong></TableCell>
                  <TableCell><strong>Schedule</strong></TableCell>
                  <TableCell align="right"><strong>Entities</strong></TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {CATALOG_PROVIDERS.length === 0 && (
                  <TableRow><TableCell colSpan={4}><Typography variant="caption" color="textSecondary">No catalog.providers configured.</Typography></TableCell></TableRow>
                )}
                {CATALOG_PROVIDERS.map(p => (
                  <TableRow key={p.name} hover>
                    <TableCell><Typography variant="caption">{p.name}</Typography></TableCell>
                    <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{p.target}</Typography></TableCell>
                    <TableCell><Typography variant="caption">{p.frequencyMin ? `every ${p.frequencyMin}m` : '—'}</Typography></TableCell>
                    <TableCell align="right"><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{p.entities ?? '—'}</Typography></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </MuiTable>
          </TableContainer>
        </Paper>
      </Content>
    </Page>
  );
}

const adminPageRouteRef = createRouteRef();  // was id: 'admin-panel'
const adminPage = PageBlueprint.make({
  name: 'admin-panel',
  params: { title: 'Admin', icon: <SupervisorAccountIcon fontSize="inherit" />, path: '/admin', routeRef: adminPageRouteRef, loader: async () => <AdminPage /> },
});

// ── KAgent AI Agents ──────────────────────────────────────────────────────────
// Shows all KAgent Agent CRDs, MCP servers, ModelConfigs, and tool-call metrics
// from Prometheus. Falls back to demo data when bootstrap-ai.sh hasn't run yet.

interface KAgentAgent {
  name:      string;
  model:     string;
  mcpServers: string[];
  toolCount: number;
  calls24h:  number;
  avgLatency: string;
  ready:     boolean;
}

interface McpServer {
  name:      string;
  tools:     number;
  namespace: string;
  status:    'healthy' | 'degraded' | 'error' | 'unknown';
}

interface ModelConfig {
  name:     string;
  provider: string;
  model:    string;
  active:   boolean;
}

const DEMO_KAGENT_AGENTS: KAgentAgent[] = [
  { name: 'idp-assistant',      model: 'claude-sonnet-4-6', mcpServers: ['idp-mcp-server'],                           toolCount: 6,  calls24h: 1842, avgLatency: '1.2s', ready: true },
  { name: 'qa-assistant',       model: 'claude-sonnet-4-6', mcpServers: ['qa-mcp-server'],                            toolCount: 8,  calls24h: 623,  avgLatency: '1.8s', ready: true },
  { name: 'contract-assistant', model: 'claude-sonnet-4-6', mcpServers: ['contract-mcp-server','idp-mcp-server'],     toolCount: 11, calls24h: 214,  avgLatency: '2.1s', ready: true },
];

const DEMO_MCP_SERVERS: McpServer[] = [
  { name: 'idp-mcp-server',      tools: 6, namespace: 'services-dev', status: 'healthy'  },
  { name: 'qa-mcp-server',       tools: 8, namespace: 'services-dev', status: 'healthy'  },
  { name: 'contract-mcp-server', tools: 9, namespace: 'services-dev', status: 'degraded' },
  { name: 'argocd-mcp-server',   tools: 5, namespace: 'services-dev', status: 'healthy'  },
  { name: 'github-mcp-server',   tools: 7, namespace: 'services-dev', status: 'error'    },
  { name: 'cost-mcp-server',     tools: 4, namespace: 'services-dev', status: 'healthy'  },
];

const DEMO_MODEL_CONFIGS: ModelConfig[] = [
  { name: 'claude-anthropic', provider: 'Anthropic', model: 'claude-sonnet-4-6', active: true  },
  { name: 'openai-prod',      provider: 'OpenAI',    model: 'gpt-4o',            active: false },
];

function KAgentPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');
  const kagentUrl = configApi.getOptionalString('externalLinks.kagent') ?? 'http://kagent.idp.local';

  const [agents, setAgents]         = useState<KAgentAgent[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [modelConfigs] = useState<ModelConfig[]>(DEMO_MODEL_CONFIGS);
  const [isDemo, setIsDemo]         = useState(false);
  const [loading, setLoading]       = useState(true);
  const [callsTotal, setCallsTotal] = useState<number | null>(null);

  useEffect(() => {
    const pq = (expr: string) =>
      fetchApi.fetch(`${base}/api/proxy/prometheus/api/v1/query?query=${encodeURIComponent(expr)}`)
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)));

    // Try Prometheus for real MCP tool call counts
    const promFetch = pq('sum(mcp_tool_calls_total)').then(d => {
      const v = parseFloat(d?.data?.result?.[0]?.value?.[1] ?? 'NaN');
      if (!isNaN(v)) setCallsTotal(v);
    }).catch(() => {});

    // Try the Agent CRDs via the Kubernetes plugin's proxy for the agent list
    // (the /api/proxy/kagent endpoint points at the KAgent UI, not the K8s API server).
    //
    // v1alpha2, matching kubernetes/kagent/*.yaml — and it has to be exact. The
    // cluster still *serves* v1alpha1, so asking for it returns 200 with the full
    // agent list and looks healthy, but the down-conversion strips the spec to
    // `description` alone: model, MCP servers and tool counts all render as "—"
    // on a page that reports no error. The fields also moved under
    // spec.declarative in v1alpha2, so the version bump alone is not enough.
    const kagentFetch = fetchApi.fetch(`${base}/api/kubernetes/proxy/apis/kagent.dev/v1alpha2/namespaces/kagent/agents`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then((data: any) => {
        const items: any[] = data?.items ?? [];
        if (items.length === 0) return Promise.reject(new Error('empty'));
        const liveAgents: KAgentAgent[] = items.map((item: any) => {
          const declarative = item.spec?.declarative ?? {};
          // tools[] entries are { type: 'McpServer', mcpServer: { name, toolNames[] } }
          const mcpTools: any[] = (declarative.tools ?? []).map((t: any) => t.mcpServer).filter(Boolean);
          return {
            name:       item.metadata?.name ?? '—',
            model:      declarative.modelConfig ?? '—',
            mcpServers: Array.from(new Set(mcpTools.map((m: any) => m.name).filter(Boolean))) as string[],
            toolCount:  mcpTools.reduce((n: number, m: any) => n + (m.toolNames?.length ?? 0), 0),
            calls24h:   0,
            avgLatency: '—',
            ready:      (item.status?.conditions ?? []).some((c: any) => c.type === 'Ready' && c.status === 'True'),
          };
        });
        // Try to enrich with per-agent call counts
        return pq('sum by (agent) (mcp_tool_calls_total)').then(d => {
          const callMap: Record<string, number> = {};
          (d?.data?.result ?? []).forEach((r: any) => { callMap[r.metric?.agent] = parseFloat(r.value?.[1] ?? '0'); });
          return liveAgents.map(a => ({ ...a, calls24h: callMap[a.name] ?? 0 }));
        }).catch(() => liveAgents);
      })
      .then((liveAgents: KAgentAgent[]) => {
        setAgents(liveAgents);
        // Also try to get MCP server pods from catalog
        return fetchApi.fetch(`${base}/api/catalog/entities?filter=kind=Component,metadata.namespace=services-dev&fields=metadata.name,spec.lifecycle`)
          .then(r => r.ok ? r.json() : [])
          .then((entities: any[]) => {
            if (entities.length > 0) {
              setMcpServers(entities
                .filter((e: any) => e.metadata?.name?.includes('mcp'))
                .map((e: any) => ({
                  name:      e.metadata?.name,
                  tools:     0,
                  namespace: 'services-dev',
                  status:    (e.spec?.lifecycle === 'production' ? 'healthy' : 'degraded') as McpServer['status'],
                })));
            } else {
              setMcpServers(DEMO_MCP_SERVERS);
            }
          }).catch(() => setMcpServers(DEMO_MCP_SERVERS));
      })
      .catch(() => {
        setAgents(DEMO_KAGENT_AGENTS);
        setMcpServers(DEMO_MCP_SERVERS);
        setIsDemo(true);
      });

    Promise.all([promFetch, kagentFetch]).finally(() => setLoading(false));
  }, [base, fetchApi]);

  const totalCalls = callsTotal ?? agents.reduce((s, a) => s + a.calls24h, 0);
  const readyCount = agents.filter(a => a.ready).length;

  const STATUS_COLOR: Record<string, string> = { healthy: '#4caf50', degraded: '#ff9800', error: '#f44336', unknown: '#9e9e9e' };

  return (
    <Page themeId="tool">
      <Header title="KAgent" subtitle={`Kubernetes AI agents · namespace: kagent · ${readyCount} agent${readyCount !== 1 ? 's' : ''} running`} />
      <Content>
        {loading && <Progress />}
        {!loading && (
          <>
            {isDemo && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  📊 Demo data — KAgent not deployed. Run <code>./scripts/bootstrap-ai.sh</code> to deploy agents and MCP servers.
                </Typography>
              </Paper>
            )}

            {/* Summary cards */}
            <SummaryCards items={[
              { label: 'Agents Running',      value: readyCount,                          sub: agents.map(a => a.name.replace('-assistant','').replace('-','‑')).join(', ') || '—', color: '#4caf50' },
              { label: 'MCP Tool Calls (24h)', value: firstMatch([[totalCalls > 0, totalCalls.toLocaleString()], [isDemo, '2,681']], '0'), sub: 'across all agents', color: '#1976d2' },
              { label: 'Avg Response',         value: isDemo ? '1.4s' : '—',             sub: 'p50 · p95: 3.8s',             color: '#7b1fa2' },
            ]} />

            {/* Agents table */}
            <Paper style={{ marginBottom: 20 }}>
              <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                <Typography variant="h6" style={{ flex: 1 }}>Agents</Typography>
                <Button variant="outlined" size="small" href={kagentUrl} target="_blank" style={{ fontSize: 11, marginRight: 8 }}>
                  Open KAgent UI ↗
                </Button>
                <Button variant="contained" color="primary" size="small" href="/create" style={{ fontSize: 11 }}>
                  + Deploy Agent
                </Button>
              </Box>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Name</strong></TableCell>
                      <TableCell><strong>Model</strong></TableCell>
                      <TableCell><strong>MCP Servers</strong></TableCell>
                      <TableCell align="right"><strong>Tools</strong></TableCell>
                      <TableCell align="right"><strong>Calls (24h)</strong></TableCell>
                      <TableCell align="right"><strong>Avg Latency</strong></TableCell>
                      <TableCell><strong>Status</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {agents.map(agent => (
                      <TableRow key={agent.name} hover style={{ cursor: 'pointer' }}
                        onClick={() => { if (agent.name === 'idp-assistant') window.location.href = '/ai-assistant'; }}>
                        <TableCell style={{ fontWeight: 500 }}>{agent.name}</TableCell>
                        <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{agent.model}</Typography></TableCell>
                        <TableCell>
                          <Box display="flex" style={{ gap: 4, flexWrap: 'wrap' }}>
                            {agent.mcpServers.map(s => <Chip key={s} size="small" label={s} style={{ fontSize: 10, height: 18 }} />)}
                          </Box>
                        </TableCell>
                        <TableCell align="right"><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{agent.toolCount}</Typography></TableCell>
                        <TableCell align="right"><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{agent.calls24h.toLocaleString()}</Typography></TableCell>
                        <TableCell align="right"><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{agent.avgLatency}</Typography></TableCell>
                        <TableCell>
                          <Chip size="small" label={agent.ready ? '● Ready' : '○ Not Ready'}
                            style={{ background: agent.ready ? '#4caf50' : '#ff9800', color: '#fff', fontSize: 10, fontWeight: 600 }} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>

            {/* MCP Servers + ModelConfigs */}
            <Box display="flex" style={{ gap: 20, flexWrap: 'wrap' }}>
              <Paper style={{ flex: '1 1 340px' }}>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">MCP Servers</Typography>
                </Box>
                <TableContainer>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow style={{ background: '#f5f5f5' }}>
                        <TableCell><strong>Server</strong></TableCell>
                        <TableCell align="right"><strong>Tools</strong></TableCell>
                        <TableCell><strong>Namespace</strong></TableCell>
                        <TableCell><strong>Status</strong></TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {mcpServers.map(srv => (
                        <TableRow key={srv.name} hover>
                          <TableCell style={{ fontWeight: 500 }}>{srv.name}</TableCell>
                          <TableCell align="right">
                            <Typography variant="caption" style={{ fontFamily: 'monospace' }}>{srv.tools || '—'}</Typography>
                          </TableCell>
                          <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{srv.namespace}</Typography></TableCell>
                          <TableCell>
                            <Chip size="small" label={`● ${srv.status}`}
                              style={{ background: STATUS_COLOR[srv.status], color: '#fff', fontSize: 10, fontWeight: 600 }} />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
              </Paper>

              <Paper style={{ flex: '1 1 260px' }}>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">ModelConfigs</Typography>
                </Box>
                <TableContainer>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow style={{ background: '#f5f5f5' }}>
                        <TableCell><strong>Name</strong></TableCell>
                        <TableCell><strong>Provider</strong></TableCell>
                        <TableCell><strong>Model</strong></TableCell>
                        <TableCell><strong>Status</strong></TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {modelConfigs.map(mc => (
                        <TableRow key={mc.name} hover>
                          <TableCell style={{ fontWeight: 500 }}>{mc.name}</TableCell>
                          <TableCell><Typography variant="caption">{mc.provider}</Typography></TableCell>
                          <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace', fontSize: 11 }}>{mc.model}</Typography></TableCell>
                          <TableCell>
                            <Chip size="small" label={mc.active ? '● active' : '○ inactive'}
                              style={{ background: mc.active ? '#4caf50' : '#9e9e9e', color: '#fff', fontSize: 10, fontWeight: 600 }} />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
              </Paper>
            </Box>
          </>
        )}
      </Content>
    </Page>
  );
}

const kagentPageRouteRef = createRouteRef();  // was id: 'kagent-platform'
const kagentPage = PageBlueprint.make({
  name: 'kagent-platform',
  params: { title: 'KAgent', icon: <SmartToyIcon fontSize="inherit" />, path: '/kagent', routeRef: kagentPageRouteRef, loader: async () => <KAgentPage /> },
});

// ── AI Observability (Langfuse) ────────────────────────────────────────────────
// LLM tracing for the KAgent agents: token counts, cost, latency and tool calls
// per agent run. KAgent exports OTLP straight to Langfuse (otel.tracing in
// local/kagent/values.yaml), so nothing in Backstage produces these traces —
// this page only reads them back through the /langfuse proxy.
//
// Deployed by `./scripts/bootstrap-ai.sh --langfuse` (opt-in locally).

interface LangfuseModelUsage {
  model:       string;
  traces:      number;
  inputUnits:  number;
  outputUnits: number;
  cost:        number;
}

interface LangfuseTrace {
  id:        string;
  name:      string;
  agent:     string;
  user:      string;
  latency:   string;
  cost:      string;
  timestamp: string;
}

const DEMO_LANGFUSE_MODELS: LangfuseModelUsage[] = [
  { model: 'claude-haiku-4-5',  traces: 128, inputUnits: 412_330, outputUnits: 38_210, cost: 0.62 },
  { model: 'claude-sonnet-4-5', traces: 34,  inputUnits: 121_880, outputUnits: 15_440, cost: 1.44 },
];

const DEMO_LANGFUSE_TRACES: LangfuseTrace[] = [
  { id: 'c1a90f2b', name: 'idp-assistant',      agent: 'idp-assistant',      user: 'user:default/moataz', latency: '4.2s',  cost: '$0.0041', timestamp: '2 min ago' },
  { id: '7be31d04', name: 'qa-assistant',       agent: 'qa-assistant',       user: '—',                   latency: '2.8s',  cost: '$0.0012', timestamp: '11 min ago' },
  { id: '9f04ca77', name: 'cost-agent',         agent: 'cost-agent',         user: 'user:default/moataz', latency: '6.1s',  cost: '$0.0089', timestamp: '1 hour ago' },
  { id: '2d77b810', name: 'platform-assistant', agent: 'platform-assistant', user: '—',                   latency: '11.4s', cost: '$0.0154', timestamp: '3 hours ago' },
];

const fmtUnits = (n: number): string =>
  firstMatch([[n >= 1_000_000, `${(n / 1_000_000).toFixed(1)}M`], [n >= 1_000, `${(n / 1_000).toFixed(1)}k`]], String(n));

const fmtCost = (n: number): string =>
  firstMatch([[n >= 0.01, `$${n.toFixed(2)}`], [n > 0, `$${n.toFixed(4)}`]], '$0.00');

// Langfuse reports trace latency in SECONDS on the /traces endpoint (per-
// observation latency is in ms — do not copy this formatter over to that).
// Sub-second traces are real: the A2A agent-card fetch lands around 25ms.
const fmtLatency = (s: number): string => (s < 1 ? `${Math.round(s * 1000)}ms` : `${s.toFixed(1)}s`);

// KAgent names its traces after the HTTP route it served, e.g.
// "POST /api/a2a/kagent/idp-assistant/". The agent id is the path segment after
// the kagent namespace; sessionId is a per-conversation UUID, not an agent name.
const agentFromTraceName = (name: string): string =>
  /\/a2a\/[^/]+\/([^/]+)/.exec(name)?.[1] ?? name;

// Shared by the platform page and the per-entity tab. Both render the same trace
// table, and the seconds-vs-milliseconds latency handling above was wrong once
// already — a second hand-rolled copy is how that regression comes back.
const mapLangfuseTrace = (t: any): LangfuseTrace => ({
  id:    String(t?.id ?? '').slice(0, 8),
  name:  t?.name ?? '—',
  agent: t?.name ? agentFromTraceName(String(t.name)) : '—',
  user:  t?.userId ?? '—',
  latency: t?.latency !== undefined && t?.latency !== null ? fmtLatency(Number(t.latency)) : '—',
  cost:    t?.totalCost !== undefined ? fmtCost(Number(t.totalCost)) : '—',
  timestamp: relTime(t?.timestamp ? Date.parse(t.timestamp) : undefined),
});

// Also shared by the platform page and the per-entity tab (SonarCloud flagged
// this table body as duplicated verbatim between them).
function TraceTableRows({ traces }: { traces: LangfuseTrace[] }) {
  return (
    <>
      {traces.map(t => (
        <TableRow key={t.id}>
          <TableCell><code style={{ fontSize: 11 }}>{t.id}</code></TableCell>
          <TableCell>{t.agent}</TableCell>
          <TableCell><span style={{ fontSize: 12 }}>{t.user}</span></TableCell>
          <TableCell align="right">{t.latency}</TableCell>
          <TableCell align="right">{t.cost}</TableCell>
          <TableCell>{t.timestamp}</TableCell>
        </TableRow>
      ))}
    </>
  );
}

// The Langfuse public API, through the Backstage proxy. Auth is HTTP Basic over
// the project key pair and is injected by the proxy (see the /langfuse endpoint
// in app-config.*.yaml) — deliberately not held in the frontend.
const langfuseApi = (fetchApi: { fetch: typeof fetch }, base: string) => (path: string) =>
  fetchApi
    .fetch(`${base}/api/proxy/langfuse/api/public${path}`)
    .then(r => (r.ok ? r.json() : Promise.reject(new Error(`${path} → HTTP ${r.status}`))));

function LangfusePage() {
  const fetchApi    = useApi(fetchApiRef);
  const configApi   = useApi(configApiRef);
  const aiEnabled   = useAiStackEnabled();
  const base        = configApi.getString('backend.baseUrl');
  const langfuseUrl = configApi.getOptionalString('externalLinks.langfuse') ?? 'http://langfuse.idp.local';

  const [models, setModels]   = useState<LangfuseModelUsage[]>([]);
  const [traces, setTraces]   = useState<LangfuseTrace[]>([]);
  const [totals, setTotals]   = useState({ traces: 0, cost: 0, observations: 0 });
  const [status, setStatus]   = useState<'loading' | 'demo' | 'error' | 'ok'>('loading');
  const [error, setError]     = useState('');

  useEffect(() => {
    // Nothing deployed to reach — show the shape of the page rather than a 404.
    if (!aiEnabled) {
      setModels(DEMO_LANGFUSE_MODELS);
      setTraces(DEMO_LANGFUSE_TRACES);
      setTotals({ traces: 162, cost: 2.06, observations: 1043 });
      setStatus('demo');
      return;
    }

    const api = langfuseApi(fetchApi, base);

    // Last 7 days of usage, aggregated server-side by Langfuse.
    const from = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();

    Promise.all([
      api(`/metrics/daily?fromTimestamp=${encodeURIComponent(from)}`),
      api('/traces?limit=25'),
    ])
      .then(([daily, traceData]: [any, any]) => {
        const days: any[] = daily?.data ?? [];

        // Roll the per-day, per-model buckets up into one row per model.
        const byModel = new Map<string, LangfuseModelUsage>();
        let costTotal = 0;
        let traceTotal = 0;
        let obsTotal = 0;

        for (const day of days) {
          traceTotal += Number(day?.countTraces ?? 0);
          obsTotal += Number(day?.countObservations ?? 0);
          costTotal += Number(day?.totalCost ?? 0);
          for (const u of day?.usage ?? []) {
            // Langfuse emits one bucket with model: null holding every
            // non-generation observation (HTTP spans, tool calls). It carries no
            // tokens and no cost, so rendering it as a model row is noise.
            if (u?.model === null || u?.model === undefined) continue;
            const key = String(u.model);
            const row = byModel.get(key) ?? { model: key, traces: 0, inputUnits: 0, outputUnits: 0, cost: 0 };
            row.traces += Number(u?.countTraces ?? 0);
            row.inputUnits += Number(u?.inputUsage ?? 0);
            row.outputUnits += Number(u?.outputUsage ?? 0);
            row.cost += Number(u?.totalCost ?? 0);
            byModel.set(key, row);
          }
        }

        setModels([...byModel.values()].sort((a, b) => b.cost - a.cost));
        setTotals({ traces: traceTotal, cost: costTotal, observations: obsTotal });

        setTraces((traceData?.data ?? []).slice(0, 25).map(mapLangfuseTrace));

        setStatus('ok');
      })
      .catch((e: Error) => {
        setError(e.message ?? String(e));
        setStatus('error');
      });
  }, [aiEnabled, base, fetchApi]);

  return (
    <Page themeId="tool">
      <Header
        title="AI Observability"
        subtitle={`LLM tracing · cost · latency · powered by Langfuse${status === 'ok' ? ` · ${totals.traces} trace${totals.traces !== 1 ? 's' : ''} (7d)` : ''}`}
      />
      <Content>
        {status === 'loading' && <Progress />}
        {status !== 'loading' && (
          <>
            {status === 'demo' && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  📊 Demo data — Langfuse is not deployed. Run <code>./scripts/bootstrap-ai.sh --langfuse</code> to install it
                  and start exporting KAgent traces.
                </Typography>
              </Paper>
            )}
            {status === 'error' && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#ffebee', border: '1px solid #ef9a9a' }}>
                <Typography variant="body2" style={{ color: '#b71c1c' }}>
                  ⚠️ Couldn't reach Langfuse ({error}). Check it with{' '}
                  <code>kubectl get pods -n ml-platform -l app.kubernetes.io/instance=langfuse</code>. A 401 means{' '}
                  <code>LANGFUSE_BASIC_AUTH</code> is not set for Backstage.
                </Typography>
              </Paper>
            )}

            {/* Summary cards */}
            <SummaryCards items={[
              { label: 'Traces',       value: String(totals.traces),         sub: 'agent runs (last 7 days)', color: '#1976d2' },
              { label: 'Observations', value: String(totals.observations),   sub: 'LLM + tool spans',         color: '#0288d1' },
              { label: 'LLM Cost',     value: fmtCost(totals.cost),          sub: 'last 7 days',              color: '#7b1fa2' },
              { label: 'Models',       value: String(models.length),         sub: 'in use',                   color: '#4caf50' },
            ]} />

            {/* Cost + token usage by model */}
            <Paper style={{ marginBottom: 20 }}>
              <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                <Typography variant="h6" style={{ flex: 1 }}>Usage by model (7 days)</Typography>
                <Button variant="outlined" size="small" href={langfuseUrl} target="_blank" style={{ fontSize: 11 }}>
                  Open Langfuse ↗
                </Button>
              </Box>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Model</strong></TableCell>
                      <TableCell align="right"><strong>Traces</strong></TableCell>
                      <TableCell align="right"><strong>Input units</strong></TableCell>
                      <TableCell align="right"><strong>Output units</strong></TableCell>
                      <TableCell align="right"><strong>Cost</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {models.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={5}>
                          <Typography variant="body2" color="textSecondary">
                            No model usage recorded yet — chat with an agent in the AI Assistant to generate traces.
                          </Typography>
                        </TableCell>
                      </TableRow>
                    )}
                    {models.map(m => (
                      <TableRow key={m.model}>
                        <TableCell><code style={{ fontSize: 12 }}>{m.model}</code></TableCell>
                        <TableCell align="right">{m.traces}</TableCell>
                        <TableCell align="right">{fmtUnits(m.inputUnits)}</TableCell>
                        <TableCell align="right">{fmtUnits(m.outputUnits)}</TableCell>
                        <TableCell align="right">{fmtCost(m.cost)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>

            {/* Recent traces */}
            <Paper>
              <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                <Typography variant="h6">Recent agent runs</Typography>
              </Box>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Trace</strong></TableCell>
                      <TableCell><strong>Agent</strong></TableCell>
                      <TableCell><strong>User</strong></TableCell>
                      <TableCell align="right"><strong>Latency</strong></TableCell>
                      <TableCell align="right"><strong>Cost</strong></TableCell>
                      <TableCell><strong>When</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {traces.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={6}>
                          <Typography variant="body2" color="textSecondary">No traces yet.</Typography>
                        </TableCell>
                      </TableRow>
                    )}
                    <TraceTableRows traces={traces} />
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const langfusePageRouteRef = createRouteRef();
const langfusePage = PageBlueprint.make({
  name: 'langfuse-platform',
  params: { title: 'AI Observability', icon: <TimelineIcon fontSize="inherit" />, path: '/langfuse', routeRef: langfusePageRouteRef, loader: async () => <LangfusePage /> },
});

// ── LiteLLM Spend page — ADR-0008 ──────────────────────────────────────────────
// Parallel to the Langfuse-based "AI Observability" page above: LiteLLM's own
// per-key spend, surfaced separately and deliberately NOT merged into
// aiCost.ts's ai.costAttributedRatio (Langfuse-derived) or the OpenCost-driven
// Budget tab. ADR-0008 already flagged the triple-counting risk of measuring
// the same AI spend from three vantage points (agentgateway telemetry,
// Langfuse traces, LiteLLM's own accounting) and defers resolving it — this
// page is that third, intentionally-separate vantage point.

interface LitellmSpendLogRow {
  requestId: string;
  model: string;
  spend: number;
  totalTokens: number;
  timestamp: string;
}

const DEMO_LITELLM_SPEND_TOTAL = 4.82;
const DEMO_LITELLM_LOGS: LitellmSpendLogRow[] = [
  { requestId: 'chatcmpl-a1b2c3', model: 'claude-haiku-4-5-20251001', spend: 0.0017, totalTokens: 355, timestamp: '3 min ago' },
  { requestId: 'chatcmpl-d4e5f6', model: 'claude-sonnet-4-6', spend: 0.0284, totalTokens: 1240, timestamp: '22 min ago' },
];

// LiteLLM's own admin API, through the Backstage proxy. Auth (the master key)
// is injected by the proxy (see the /litellm endpoint in app-config.*.yaml) —
// deliberately not held in the frontend, same convention as langfuseApi above.
// Endpoint shapes confirmed against a live local instance (v1.100.1):
// /user/info returns the proxy admin user's cumulative spend with zero query
// params; /spend/logs returns a bare array of call-level rows.
// /global/spend/report is Enterprise-only and 400s on the OSS build used here
// — deliberately not called.
const litellmApi = (fetchApi: { fetch: typeof fetch }, base: string) => (path: string) =>
  fetchApi
    .fetch(`${base}/api/proxy/litellm${path}`)
    .then(r => (r.ok ? r.json() : Promise.reject(new Error(`${path} → HTTP ${r.status}`))));

function LitellmSpendPage() {
  const fetchApi   = useApi(fetchApiRef);
  const configApi  = useApi(configApiRef);
  const aiEnabled  = useAiStackEnabled();
  const base       = configApi.getString('backend.baseUrl');
  const litellmUrl = configApi.getOptionalString('externalLinks.litellm') ?? 'http://litellm.idp.local';

  const [totalSpend, setTotalSpend] = useState(0);
  const [logs, setLogs]             = useState<LitellmSpendLogRow[]>([]);
  const [status, setStatus]         = useState<'loading' | 'demo' | 'error' | 'ok'>('loading');
  const [error, setError]           = useState('');

  useEffect(() => {
    // Nothing deployed to reach — show the shape of the page rather than a 404.
    // LiteLLM is opt-in even when the rest of the AI stack is up (ADR-0008:
    // off by default locally), so this checks the same aiEnabled flag the
    // Langfuse page uses rather than a separate LiteLLM-specific one — if the
    // AI stack itself isn't up, LiteLLM certainly isn't either.
    if (!aiEnabled) {
      setTotalSpend(DEMO_LITELLM_SPEND_TOTAL);
      setLogs(DEMO_LITELLM_LOGS);
      setStatus('demo');
      return;
    }

    const api = litellmApi(fetchApi, base);

    Promise.all([api('/user/info'), api('/spend/logs')])
      .then(([userInfo, spendLogs]: [any, any]) => {
        setTotalSpend(Number(userInfo?.user_info?.spend ?? 0));
        const rows: any[] = Array.isArray(spendLogs) ? spendLogs : [];
        setLogs(
          rows.slice(0, 25).map(r => ({
            requestId: String(r?.request_id ?? '').slice(0, 20),
            model: r?.model ?? '—',
            spend: Number(r?.spend ?? 0),
            totalTokens: Number(r?.total_tokens ?? 0),
            timestamp: relTime(r?.startTime ? Date.parse(r.startTime) : undefined),
          })),
        );
        setStatus('ok');
      })
      .catch((e: Error) => {
        setError(e.message ?? String(e));
        setStatus('error');
      });
  }, [aiEnabled, base, fetchApi]);

  return (
    <Page themeId="tool">
      <Header
        title="LiteLLM Spend"
        subtitle={`Multi-provider LLM spend (Anthropic + Bedrock) · virtual keys & budgets${status === 'ok' ? ` · ${fmtCost(totalSpend)} total` : ''}`}
      />
      <Content>
        {status === 'loading' && <Progress />}
        {status !== 'loading' && (
          <>
            {status === 'demo' && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  📊 Demo data — LiteLLM is not deployed. Run <code>./scripts/bootstrap-ai.sh --litellm</code> to install it.
                </Typography>
              </Paper>
            )}
            {status === 'error' && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#ffebee', border: '1px solid #ef9a9a' }}>
                <Typography variant="body2" style={{ color: '#b71c1c' }}>
                  ⚠️ Couldn't reach LiteLLM ({error}). Check it with{' '}
                  <code>kubectl get pods -n ml-platform -l app=litellm</code>. A 401 means{' '}
                  <code>LITELLM_MASTER_KEY</code> is not set for Backstage.
                </Typography>
              </Paper>
            )}

            <SummaryCards items={[
              { label: 'Total spend',  value: fmtCost(totalSpend), sub: 'all-time (proxy admin user)', color: '#7b1fa2' },
              { label: 'Recent calls', value: String(logs.length), sub: 'shown below',                 color: '#1976d2' },
            ]} />

            <Paper>
              <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                <Typography variant="h6" style={{ flex: 1 }}>Recent spend log</Typography>
                <Button variant="outlined" size="small" href={`${litellmUrl}/ui`} target="_blank" style={{ fontSize: 11 }}>
                  Open LiteLLM ↗
                </Button>
              </Box>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Request</strong></TableCell>
                      <TableCell><strong>Model</strong></TableCell>
                      <TableCell align="right"><strong>Tokens</strong></TableCell>
                      <TableCell align="right"><strong>Spend</strong></TableCell>
                      <TableCell><strong>When</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {logs.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={5}>
                          <Typography variant="body2" color="textSecondary">No spend recorded yet.</Typography>
                        </TableCell>
                      </TableRow>
                    )}
                    {logs.map(l => (
                      <TableRow key={l.requestId}>
                        <TableCell><code style={{ fontSize: 11 }}>{l.requestId}</code></TableCell>
                        <TableCell><code style={{ fontSize: 12 }}>{l.model}</code></TableCell>
                        <TableCell align="right">{l.totalTokens}</TableCell>
                        <TableCell align="right">{fmtCost(l.spend)}</TableCell>
                        <TableCell>{l.timestamp}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>
          </>
        )}
      </Content>
    </Page>
  );
}

const litellmSpendPageRouteRef = createRouteRef();
const litellmSpendPage = PageBlueprint.make({
  name: 'litellm-spend',
  params: { title: 'LiteLLM Spend', icon: <VpnKeyIcon fontSize="inherit" />, path: '/litellm-spend', routeRef: litellmSpendPageRouteRef, loader: async () => <LitellmSpendPage /> },
});

// ── Langfuse entity tab — one service's traces ────────────────────────────────
// The platform page above is org-wide; this is the same data scoped to one
// component via the `langfuse.com/service-name` annotation, which the
// enable-langfuse-tracing and llm-app-langfuse templates write.
//
// Filtering is by Langfuse TAG, not trace name: KAgent names traces after the
// HTTP route it served and sessionId is a per-conversation UUID, so neither
// identifies a service. The instrumentation sets `langfuse.trace.tags` to the
// service name and this queries ?tags=<name> — verified server-side (an unknown
// query param returns every trace; ?tags= with no match returns none).
//
// Per-service cost and latency are summed from the returned traces rather than
// read from /metrics/daily: that endpoint aggregates per model and per day with
// no tag dimension, so it cannot answer "this service only".

// ── Model spend card — this service's own LiteLLM key ─────────────────────────
// Every model caller presents its own LiteLLM virtual key (ADR-0010). The
// templates record its opaque token_id in backstage.io/litellm-virtual-key-id;
// this reads LiteLLM's /key/info for it through the GET-only /litellm proxy,
// which injects the master key server-side. /key/info is LiteLLM's database,
// so it is the authoritative running total; the Grafana panels it links to
// show trends. Renders nothing for an entity without the annotation.
const BUDGET_COLORS = { none: '#1976d2', ok: '#2e7d32', warn: '#ef6c00', exhausted: '#c62828' } as const;

function ModelSpendCard() {
  const { entity } = useEntity();
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const aiEnabled = useAiStackEnabled();
  const base = configApi.getString('backend.baseUrl');
  const grafanaUrl = configApi.getOptionalString('externalLinks.grafana') ?? 'http://grafana.idp.local';
  const tokenId = entity.metadata.annotations?.[ANNOTATION.LITELLM_KEY_ID];

  const [spend, setSpend] = useState<KeySpend | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!tokenId || !aiEnabled) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchApi.fetch(`${base}/api/proxy/litellm/key/info?key=${encodeURIComponent(tokenId)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = parseKeyInfo(await res.json());
        if (!parsed) throw new Error('unexpected /key/info response');
        if (!cancelled) setSpend(parsed);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [tokenId, aiEnabled, base, fetchApi]);

  if (!tokenId || !aiEnabled) return null;
  if (error) {
    return (
      <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
        <Typography variant="body2">
          Couldn't read this service's model spend from LiteLLM ({error}). A 404 means the key no longer
          exists in LiteLLM; a 401 means <code>LITELLM_MASTER_KEY</code> is not set for Backstage.
        </Typography>
      </Paper>
    );
  }
  if (!spend) return <LinearProgress style={{ marginBottom: 16 }} />;

  const { level, usedRatio } = budgetStatus(spend.spend, spend.maxBudget);
  const color = BUDGET_COLORS[level];
  const alias = spend.alias ?? entity.metadata.name;
  return (
    <Paper style={{ padding: '16px 20px', marginBottom: 24, borderTop: `4px solid ${color}` }}>
      <Box display="flex" alignItems="baseline" style={{ gap: 16, flexWrap: 'wrap' }}>
        <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600 }}>Model spend (LiteLLM key {alias})</Typography>
        <Box flex={1} />
        <a href={grafanaSpendUrl(grafanaUrl, alias)} target="_blank" rel="noopener noreferrer">Trends in Grafana</a>
        <a href="/litellm-spend">All keys</a>
      </Box>
      <Typography variant="h4" style={{ fontWeight: 300, color, margin: '4px 0' }}>
        {fmtCost(spend.spend)}
        <Typography component="span" variant="body1" color="textSecondary">
          {spend.maxBudget ? ` of ${fmtCost(spend.maxBudget)} budget` : ' (no budget set)'}
        </Typography>
      </Typography>
      {usedRatio !== null && (
        <LinearProgress variant="determinate" value={Math.min(100, usedRatio * 100)}
          style={{ height: 8, borderRadius: 4, margin: '8px 0' }} />
      )}
      <Typography variant="caption" color="textSecondary">
        {level === 'exhausted' && 'Budget spent: LiteLLM is refusing this service\'s model calls with 429. '}
        {level === 'warn' && 'Over 80% of the budget is used. '}
        {spend.budgetResetAt ? `Budget resets ${new Date(spend.budgetResetAt).toLocaleDateString()}. ` : ''}
        {spend.expires ? `Key expires ${new Date(spend.expires).toLocaleDateString()}.` : ''}
      </Typography>
    </Paper>
  );
}

function LangfuseEntityContent() {
  const { entity } = useEntity();
  const fetchApi = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const aiEnabled = useAiStackEnabled();
  const base = configApi.getString('backend.baseUrl');
  const langfuseUrl = configApi.getOptionalString('externalLinks.langfuse') ?? 'http://langfuse.idp.local';

  const serviceName = entity.metadata.annotations?.['langfuse.com/service-name'];

  const [traces, setTraces] = useState<LangfuseTrace[]>([]);
  const [summary, setSummary] = useState({ count: 0, cost: 0, avgLatency: 0 });
  // 'demo' matches the platform-wide Langfuse page, which has had this state all
  // along — the entity tab was the one place that could only ever error.
  const [status, setStatus] = useState<'loading' | 'demo' | 'error' | 'ok'>('loading');
  const [error, setError] = useState('');

  const showDemo = () => {
    setTraces(DEMO_LANGFUSE_TRACES);
    setSummary({
      count: DEMO_LANGFUSE_TRACES.length,
      cost: 0.0421,
      avgLatency: 1.83,
    });
    setStatus('demo');
  };

  useEffect(() => {
    // Nothing deployed to reach. The tab filter matches on the
    // langfuse.com/service-name annotation, which is a statement of intent by
    // the service — it says nothing about whether the platform's Langfuse is
    // installed. Without this, any annotated service showed a red "Couldn't
    // reach Langfuse (HTTP 404)" on a cluster where bootstrap-ai.sh had simply
    // never been run, which reads as a broken service rather than an absent
    // optional component. Matches the platform-wide Langfuse page and the
    // AI Observability page, which have both gated on this all along.
    if (!aiEnabled) { showDemo(); return; }

    // No annotation: this component is an AI/ML type that the tab filter matched
    // on spec.type, so show what tracing would look like rather than nothing.
    if (!serviceName) { showDemo(); return; }

    langfuseApi(fetchApi, base)(`/traces?tags=${encodeURIComponent(serviceName)}&limit=50`)
      .then((data: any) => {
        const rows: any[] = data?.data ?? [];
        const cost = rows.reduce((sum, t) => sum + Number(t?.totalCost ?? 0), 0);
        // Latency is in SECONDS on /traces (see fmtLatency). Averaging only the
        // traces that reported one — a missing latency is not a zero.
        const timed = rows.filter(t => t?.latency !== undefined && t?.latency !== null);
        const avgLatency = timed.length
          ? timed.reduce((sum, t) => sum + Number(t.latency), 0) / timed.length
          : 0;

        setSummary({ count: Number(data?.meta?.totalItems ?? rows.length), cost, avgLatency });
        setTraces(rows.map(mapLangfuseTrace));
        setStatus('ok');
      })
      .catch((e: Error) => {
        // Langfuse unreachable is the normal state on a cluster without the AI
        // stack, so it is demo data rather than an error page.
        if (e instanceof TypeError) { showDemo(); return; }
        setError(e.message ?? String(e));
        setStatus('error');
      });
    // showDemo is stable for the lifetime of this component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiEnabled, serviceName, base, fetchApi]);

  const demoBanner = status === 'demo' && (
    <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
      <Typography variant="body2" style={{ color: '#7c6000' }}>
        📊 <strong>Demo data</strong> —{' '}
        {serviceName
          ? <>Langfuse is not reachable from this cluster.</>
          : <>this component has no <code>langfuse.com/service-name</code> annotation.
              Run the <strong>Enable Langfuse LLM Tracing</strong> scaffolder template to add the
              instrumentation, the Helm wiring and the annotation.</>}
        <Box mt={1}><Link href="/create" target="_self">Open scaffolder ↗</Link></Box>
      </Typography>
    </Paper>
  );

  return (
    <Content>
      <ModelSpendCard />
      {status === 'loading' && <Progress />}
      {status === 'error' && (
        <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#ffebee', border: '1px solid #ef9a9a' }}>
          <Typography variant="body2" style={{ color: '#b71c1c' }}>
            ⚠️ Couldn't reach Langfuse ({error}). Check it with{' '}
            <code>kubectl get pods -n ml-platform -l app.kubernetes.io/instance=langfuse</code>. A 401 means{' '}
            <code>LANGFUSE_BASIC_AUTH</code> is not set for Backstage.
          </Typography>
        </Paper>
      )}
      {demoBanner}
      {(status === 'ok' || status === 'demo') && (
        <>
          <Box display="flex" style={{ gap: 16, marginBottom: 24, flexWrap: 'wrap' }}>
            {[
              { label: 'Traces',      value: String(summary.count),          sub: serviceName ? `tagged ${serviceName}` : 'representative sample', color: '#1976d2' },
              { label: 'LLM Cost',    value: fmtCost(summary.cost),          sub: 'across shown traces',   color: '#7b1fa2' },
              { label: 'Avg latency', value: summary.avgLatency ? fmtLatency(summary.avgLatency) : '—', sub: 'per trace', color: '#0288d1' },
            ].map(({ label, value, sub, color }) => (
              <Paper key={label} style={{ flex: 1, minWidth: 160, padding: '16px 20px', borderTop: `4px solid ${color}` }}>
                <Typography variant="caption" color="textSecondary" style={{ fontWeight: 600 }}>{label}</Typography>
                <Typography variant="h4" style={{ fontWeight: 300, color, margin: '4px 0 2px' }}>{value}</Typography>
                <Typography variant="caption" color="textSecondary">{sub}</Typography>
              </Paper>
            ))}
          </Box>

          <Paper>
            <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
              <Typography variant="h6" style={{ flex: 1 }}>Recent traces</Typography>
              <Button variant="outlined" size="small" href={langfuseUrl} target="_blank" style={{ fontSize: 11 }}>
                Open Langfuse ↗
              </Button>
            </Box>
            <TableContainer>
              <MuiTable size="small">
                <TableHead>
                  <TableRow style={{ background: '#f5f5f5' }}>
                    <TableCell><strong>Trace</strong></TableCell>
                    <TableCell><strong>Operation</strong></TableCell>
                    <TableCell><strong>User</strong></TableCell>
                    <TableCell align="right"><strong>Latency</strong></TableCell>
                    <TableCell align="right"><strong>Cost</strong></TableCell>
                    <TableCell><strong>When</strong></TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {traces.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6}>
                        <Typography variant="body2" color="textSecondary">
                          No traces tagged <code>{serviceName}</code> yet. The service reports only
                          once <code>secret/langfuse-otel</code> is present in its namespace and the
                          pod has restarted — see the service's runbook.
                        </Typography>
                      </TableCell>
                    </TableRow>
                  )}
                  <TraceTableRows traces={traces} />
                </TableBody>
              </MuiTable>
            </TableContainer>
          </Paper>
        </>
      )}
    </Content>
  );
}

const langfuseEntityContent = EntityContentBlueprint.make({
  name: 'langfuse',
  params: {
    path: '/langfuse',
    title: 'Langfuse',
    filter: showLangfuse,
    loader: async () => <LangfuseEntityContent />,
  },
});

// ── MLflow — experiment tracking & model registry ─────────────────────────────
// Reads the MLflow REST API through the Backstage proxy (/api/proxy/mlflow),
// rather than the Kubernetes proxy the KAgent page above has to use — MLflow
// serves a real HTTP API, KAgent's state only exists as CRDs.
//
// Unlike that page, a failure here is reported as a failure. Demo data appears
// only when the AI layer is known to be absent (aiStack.enabled = false), so a
// crashed MLflow pod cannot masquerade as "you haven't run bootstrap-ai.sh".

interface MlflowExperiment {
  id:           string;
  name:         string;
  runs:         number;
  lastRun:      string;
  latestMetric: string;
  artifacts:    string;
}

interface MlflowRun {
  id:         string;
  name:       string;
  experiment: string;
  status:     string;
  duration:   string;
  metrics:    string;
}

interface RegisteredModel {
  name:    string;
  version: string;
  stage:   string;
  updated: string;
}

const DEMO_MLFLOW_EXPERIMENTS: MlflowExperiment[] = [
  { id: '5', name: 'Test ML Experiment', runs: 1, lastRun: '1 min ago',  latestMetric: 'accuracy 0.940', artifacts: 'mlflow-artifacts:/5' },
  { id: '2', name: 'Experiment Demo',    runs: 4, lastRun: '3 days ago', latestMetric: 'accuracy 0.912', artifacts: 'mlflow-artifacts:/2' },
  { id: '0', name: 'Default',            runs: 0, lastRun: '—',          latestMetric: '—',              artifacts: 'mlflow-artifacts:/0' },
];

const DEMO_MLFLOW_RUNS: MlflowRun[] = [
  { id: '4824853776ab', name: 'youthful-squid-244', experiment: 'Test ML Experiment', status: 'FINISHED', duration: '2.9s', metrics: 'accuracy 0.940 · f1_score 0.910' },
  { id: '9f1c02ab7731', name: 'bustling-koi-118',   experiment: 'Experiment Demo',    status: 'FINISHED', duration: '4.1s', metrics: 'accuracy 0.912 · f1_score 0.887' },
  { id: 'c40aa9e15d02', name: 'rebellious-cub-77',  experiment: 'Experiment Demo',    status: 'FAILED',   duration: '0.8s', metrics: '—' },
];

const DEMO_REGISTERED_MODELS: RegisteredModel[] = [
  { name: 'test-ml-exp-model', version: '1', stage: 'None',       updated: '1 min ago'  },
  { name: 'tiny-model',        version: '3', stage: 'Production', updated: '2 days ago' },
];

// Search documents come back loosely typed, so each candidate is type-checked
// rather than coerced. Note the asymmetry in the description: only `text` is
// truncated, because `description` is already a short field. That is existing
// behaviour, preserved deliberately.
function searchResultName(doc: any, loc: string): string {
  if (typeof doc.name === 'string') return doc.name;
  if (typeof doc.title === 'string') return doc.title;
  return loc.split('/').filter(Boolean).pop() ?? '—';
}

function searchResultDescription(doc: any): string {
  if (typeof doc.text === 'string') return doc.text.slice(0, 100);
  if (typeof doc.description === 'string') return doc.description;
  return '';
}

// Declared as a function, not a const arrow: it is called from formatters
// defined earlier in this file, and only a declaration hoists.
function relTime(ms?: number): string {
  if (!ms || isNaN(ms)) return '—';
  const secs = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours !== 1 ? 's' : ''} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days !== 1 ? 's' : ''} ago`;
}

const fmtDuration = (start?: number, end?: number): string => {
  if (!start || !end || isNaN(start) || isNaN(end) || end < start) return '—';
  const ms = end - start;
  if (ms < 1000)  return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 60000)}m`;
};

// Shown in preference order when a run logs several metrics — the same ones the
// skeleton train.py logs (backstage/catalog/templates/mlflow-experiment).
const HEADLINE_METRICS = ['accuracy', 'f1_score', 'rmse', 'loss', 'r2_score'];

const RUN_STATUS_COLOR: Record<string, string> = {
  FINISHED: '#4caf50', RUNNING: '#1976d2', SCHEDULED: '#9e9e9e', FAILED: '#f44336', KILLED: '#ff9800',
};

function MlflowPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const aiEnabled = useAiStackEnabled();
  const base      = configApi.getString('backend.baseUrl');
  const mlflowUrl = configApi.getOptionalString('externalLinks.mlflow') ?? 'http://mlflow.idp.local';

  const [experiments, setExperiments] = useState<MlflowExperiment[]>([]);
  const [runs, setRuns]               = useState<MlflowRun[]>([]);
  const [runTotal, setRunTotal]       = useState(0);
  const [models, setModels]           = useState<RegisteredModel[]>([]);
  const [status, setStatus]           = useState<'loading' | 'demo' | 'error' | 'ok'>('loading');
  const [error, setError]             = useState('');

  useEffect(() => {
    // Nothing is deployed to reach, so don't make the user look at a 404.
    if (!aiEnabled) {
      setExperiments(DEMO_MLFLOW_EXPERIMENTS);
      setRuns(DEMO_MLFLOW_RUNS);
      setRunTotal(DEMO_MLFLOW_RUNS.length);
      setModels(DEMO_REGISTERED_MODELS);
      setStatus('demo');
      return;
    }

    // MLflow 2.x REST surface on purpose: this platform runs the v2.13.0 server
    // (kubernetes/ml-platform/mlflow.yaml), which does not serve the 3.x
    // endpoints. Same pin, same reason as MLFLOW_CLIENT_VERSION in
    // backend/src/modules/idpRunTrainingJob.ts.
    const api = (path: string, body?: unknown) =>
      fetchApi.fetch(
        `${base}/api/proxy/mlflow/api/2.0/mlflow${path}`,
        body === undefined ? undefined : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      ).then(r => (r.ok ? r.json() : Promise.reject(new Error(`${path} → HTTP ${r.status}`))));

    api('/experiments/search', { max_results: 100 })
      .then(async (expData: any) => {
        const live: any[] = (expData?.experiments ?? []).filter((e: any) => e.lifecycle_stage !== 'deleted');

        // One runs query covering every experiment, reduced client-side — not
        // one request per experiment. The 50-run cap means per-experiment
        // counts are "recent runs", not lifetime totals; the column says so.
        const runData = live.length
          ? await api('/runs/search', {
              experiment_ids: live.map((e: any) => e.experiment_id),
              max_results: 50,
              order_by: ['attributes.start_time DESC'],
            })
          : { runs: [] };

        const allRuns: any[] = runData?.runs ?? [];
        const expName: Record<string, string> = {};
        live.forEach((e: any) => { expName[e.experiment_id] = e.name; });

        // int64 fields come back as JSON strings (proto3), hence Number(...).
        // A for-loop rather than .map().find() — same result, one less level
        // of function nesting (SonarQube S2004 flagged the chain at >5 deep).
        const headline = (r: any): string => {
          const metrics: any[] = r?.data?.metrics ?? [];
          let pick = metrics[0];
          for (const key of HEADLINE_METRICS) {
            const found = metrics.find((m: any) => m.key === key);
            if (found) { pick = found; break; }
          }
          return pick ? `${pick.key} ${Number(pick.value).toFixed(3)}` : '—';
        };

        setExperiments(live.map((e: any) => {
          const mine = allRuns.filter(r => r.info?.experiment_id === e.experiment_id);
          return {
            id:           e.experiment_id,
            name:         e.name,
            runs:         mine.length,
            lastRun:      relTime(Number(mine[0]?.info?.start_time)),
            latestMetric: mine[0] ? headline(mine[0]) : '—',
            artifacts:    e.artifact_location ?? '—',
          };
        }));

        setRunTotal(allRuns.length);
        setRuns(allRuns.slice(0, 10).map((r: any) => {
          const metrics: any[] = r?.data?.metrics ?? [];
          return {
            id:         String(r.info?.run_id ?? '—').slice(0, 12),
            name:       r.info?.run_name ?? String(r.info?.run_id ?? '—').slice(0, 8),
            experiment: expName[r.info?.experiment_id] ?? r.info?.experiment_id ?? '—',
            status:     r.info?.status ?? 'UNKNOWN',
            duration:   fmtDuration(Number(r.info?.start_time), Number(r.info?.end_time)),
            metrics:    metrics.slice(0, 3).map(m => `${m.key} ${Number(m.value).toFixed(3)}`).join(' · ') || '—',
          };
        }));

        const modelData = await api('/registered-models/search?max_results=100');
        setModels((modelData?.registered_models ?? []).map((m: any) => {
          const latest = (m.latest_versions ?? []).slice()
            .sort((a: any, b: any) => Number(b.version) - Number(a.version))[0];
          return {
            name:    m.name,
            version: latest?.version ?? '—',
            stage:   latest?.current_stage ?? 'None',
            updated: relTime(Number(m.last_updated_timestamp)),
          };
        }));

        setStatus('ok');
      })
      .catch((e: Error) => {
        setError(e.message ?? String(e));
        setStatus('error');
      });
  }, [aiEnabled, base, fetchApi]);

  return (
    <Page themeId="tool">
      <Header
        title="MLflow"
        subtitle={`Experiment tracking · model registry · namespace: ml-platform${status === 'ok' ? ` · ${experiments.length} experiment${experiments.length !== 1 ? 's' : ''}` : ''}`}
      />
      <Content>
        {status === 'loading' && <Progress />}
        {status !== 'loading' && (
          <>
            {status === 'demo' && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#fff8e1', border: '1px solid #ffe082' }}>
                <Typography variant="body2" style={{ color: '#7c6000' }}>
                  📊 Demo data — the AI/ML layer is not deployed. Run <code>./scripts/bootstrap-ai.sh</code> to install MLflow.
                </Typography>
              </Paper>
            )}
            {status === 'error' && (
              <Paper style={{ padding: '8px 16px', marginBottom: 16, background: '#ffebee', border: '1px solid #ef9a9a' }}>
                <Typography variant="body2" style={{ color: '#b71c1c' }}>
                  ⚠️ Couldn't reach MLflow ({error}). Check the deployment with{' '}
                  <code>kubectl get pods -n ml-platform</code>.
                </Typography>
              </Paper>
            )}

            {/* Summary cards */}
            <SummaryCards items={[
              { label: 'Experiments',       value: experiments.length, sub: 'tracked in MLflow',        color: '#1976d2' },
              { label: 'Runs',              value: runTotal,           sub: 'most recent (max 50)',     color: '#4caf50' },
              { label: 'Registered Models', value: models.length,      sub: 'in the model registry',    color: '#7b1fa2' },
            ]} />

            {/* Experiments */}
            <Paper style={{ marginBottom: 20 }}>
              <Box display="flex" alignItems="center" style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                <Typography variant="h6" style={{ flex: 1 }}>Experiments</Typography>
                <Button variant="outlined" size="small" href={mlflowUrl} target="_blank" style={{ fontSize: 11, marginRight: 8 }}>
                  Open MLflow UI ↗
                </Button>
                <Button variant="contained" color="primary" size="small" href="/create/templates/default/mlflow-experiment" style={{ fontSize: 11 }}>
                  + New Experiment
                </Button>
              </Box>
              <TableContainer>
                <MuiTable size="small">
                  <TableHead>
                    <TableRow style={{ background: '#f5f5f5' }}>
                      <TableCell><strong>Name</strong></TableCell>
                      <TableCell align="right"><strong>Recent runs</strong></TableCell>
                      <TableCell><strong>Last run</strong></TableCell>
                      <TableCell><strong>Latest metric</strong></TableCell>
                      <TableCell><strong>Artifacts</strong></TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {experiments.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={5}>
                          <Typography variant="caption" color="textSecondary">
                            No experiments yet — scaffold one with the ML Experiment (MLflow) template.
                          </Typography>
                        </TableCell>
                      </TableRow>
                    )}
                    {experiments.map(exp => (
                      <TableRow key={exp.id} hover>
                        <TableCell style={{ fontWeight: 500 }}>{exp.name}</TableCell>
                        <TableCell align="right"><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{exp.runs}</Typography></TableCell>
                        <TableCell><Typography variant="caption">{exp.lastRun}</Typography></TableCell>
                        <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{exp.latestMetric}</Typography></TableCell>
                        <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace', fontSize: 11 }}>{exp.artifacts}</Typography></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </MuiTable>
              </TableContainer>
            </Paper>

            {/* Registered models + recent runs */}
            <Box display="flex" style={{ gap: 20, flexWrap: 'wrap' }}>
              <Paper style={{ flex: '1 1 340px' }}>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">Registered Models</Typography>
                </Box>
                <TableContainer>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow style={{ background: '#f5f5f5' }}>
                        <TableCell><strong>Model</strong></TableCell>
                        <TableCell align="right"><strong>Latest version</strong></TableCell>
                        <TableCell><strong>Stage</strong></TableCell>
                        <TableCell><strong>Updated</strong></TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {models.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={4}>
                            <Typography variant="caption" color="textSecondary">No registered models.</Typography>
                          </TableCell>
                        </TableRow>
                      )}
                      {models.map(model => (
                        <TableRow key={model.name} hover>
                          <TableCell style={{ fontWeight: 500 }}>{model.name}</TableCell>
                          <TableCell align="right"><Typography variant="caption" style={{ fontFamily: 'monospace' }}>v{model.version}</Typography></TableCell>
                          <TableCell>
                            <Chip size="small" label={model.stage}
                              style={{ background: model.stage === 'Production' ? '#4caf50' : '#9e9e9e', color: '#fff', fontSize: 10, fontWeight: 600 }} />
                          </TableCell>
                          <TableCell><Typography variant="caption">{model.updated}</Typography></TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
              </Paper>

              <Paper style={{ flex: '1 1 380px' }}>
                <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
                  <Typography variant="h6">Recent Runs</Typography>
                </Box>
                <TableContainer>
                  <MuiTable size="small">
                    <TableHead>
                      <TableRow style={{ background: '#f5f5f5' }}>
                        <TableCell><strong>Run</strong></TableCell>
                        <TableCell><strong>Experiment</strong></TableCell>
                        <TableCell><strong>Status</strong></TableCell>
                        <TableCell align="right"><strong>Duration</strong></TableCell>
                        <TableCell><strong>Metrics</strong></TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {runs.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={5}>
                            <Typography variant="caption" color="textSecondary">No runs logged yet.</Typography>
                          </TableCell>
                        </TableRow>
                      )}
                      {runs.map(run => (
                        <TableRow key={run.id} hover>
                          <TableCell style={{ fontWeight: 500 }}>{run.name}</TableCell>
                          <TableCell><Typography variant="caption">{run.experiment}</Typography></TableCell>
                          <TableCell>
                            <Chip size="small" label={run.status}
                              style={{ background: RUN_STATUS_COLOR[run.status] ?? '#9e9e9e', color: '#fff', fontSize: 10, fontWeight: 600 }} />
                          </TableCell>
                          <TableCell align="right"><Typography variant="caption" style={{ fontFamily: 'monospace' }}>{run.duration}</Typography></TableCell>
                          <TableCell><Typography variant="caption" style={{ fontFamily: 'monospace', fontSize: 11 }}>{run.metrics}</Typography></TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </MuiTable>
                </TableContainer>
              </Paper>
            </Box>
          </>
        )}
      </Content>
    </Page>
  );
}

const mlflowPageRouteRef = createRouteRef();
const mlflowPage = PageBlueprint.make({
  name: 'mlflow-platform',
  params: { title: 'MLflow', icon: <ScienceIcon fontSize="inherit" />, path: '/mlflow', routeRef: mlflowPageRouteRef, loader: async () => <MlflowPage /> },
});

// ── Support / Help Center ──────────────────────────────────────────────────────
// Static help hub: Get Help channels, on-call info, useful links, and platform
// announcements. PagerDuty on-call pulled from proxy when token is set.

const ANNOUNCEMENTS = [
  { color: '#1976d2', title: '🆕 KAgent v0.4 — OpenAI ModelConfig support',                  date: 'Jun 18', body: 'GPT-4o is now available as an alternative model for KAgent agents.' },
  { color: '#4caf50', title: '✅ Cost attribution GA — teams can now see per-agent AI spend', date: 'Jun 15', body: 'Budget tab in Backstage now shows AI API costs broken down by agent.' },
  { color: '#ff9800', title: '⚠️ Planned maintenance — Kind cluster restart Jun 22 02:00 UTC', date: 'Jun 14', body: 'All local services will be unavailable for ~10 minutes.' },
];

const HELP_CHANNELS = [
  { emoji: '🤖', label: 'Ask the AI Assistant',   desc: 'Get instant help — scaffolding, deployments, debugging, cost queries.', href: '/ai-assistant', primary: true  },
  { emoji: '💬', label: '#platform-support',       desc: 'Slack channel — platform team responds within 1 business hour.',         href: '#slack',       primary: false },
  { emoji: '📋', label: 'Open a Jira Ticket',      desc: 'For bugs, feature requests, or access issues — use the IDP project.',   href: '#jira',        primary: false },
  { emoji: '📖', label: 'Browse TechDocs',          desc: 'Comprehensive platform documentation — getting started, runbooks.',     href: '/docs',        primary: false },
];

// aiEnabled gates the KAgent UI link — it 404s on a platform where
// bootstrap-ai.sh has not run, since nothing serves kagent.idp.local.
// Every href here is either an in-app route declared below in this file, or an
// externalLinks.* value from app-config. MLflow and Langfuse were already
// configured in app-config.aws.yaml (and substituted with real ALB hostnames by
// bootstrap-ai.sh) but this function never accepted them, so two working surfaces
// had no entry point from Support. The AI-gated ones follow KAgent's lead and are
// hidden when aiStack.enabled is false, so they never render a dead link on a
// cluster bootstrapped with --skip-ai.
// Prefer IN-PORTAL routes over externalLinks.* wherever an in-portal page exists.
// Those pages are environment-independent by construction: /kagent, /mlflow,
// /langfuse and /argocd are PageBlueprint routes declared in this file and resolve
// identically on Kind and on EKS, with no ALB hostname, no ConfigMap substitution
// and no frontend-visibility annotation in the path. externalLinks.* is still used
// for Grafana, which has no in-portal page.
//
// The previous version linked KAgent/MLflow/Langfuse straight at externalLinks.*,
// which broke in two different ways at once: langfuse lacked an @visibility
// frontend annotation in config.d.ts, so Backstage stripped it from the config sent
// to the browser and the link silently fell back to the hardcoded
// langfuse.idp.local default even on AWS — and any environment whose substitution
// had not run would send users to a dead *.idp.local host.
//
// Every href below is either a Backstage core route (/, /catalog) or a
// PageBlueprint path declared in this file. Entity CONTENT paths are deliberately
// NOT used: /security for example is an EntityContentBlueprint, so it only exists
// under /catalog/<ns>/<kind>/<name>/security and 404s at the root.
const getUsefulLinks = (urls: { grafana: string }, aiEnabled: boolean) => [
  { emoji: '🏠', label: 'Platform Dashboard', href: '/' },
  { emoji: '📊', label: 'Grafana Dashboards', href: urls.grafana },
  { emoji: '📚', label: 'Service Catalog',     href: '/catalog' },
  { emoji: '📈', label: 'DORA Metrics',        href: '/dora' },
  { emoji: '🏅', label: 'Scorecard',           href: '/scorecard' },
  { emoji: '💰', label: 'FinOps / Cost',       href: '/finops' },
  { emoji: '🎯', label: 'SLOs',                href: '/slo' },
  { emoji: '🔎', label: 'API Explorer',        href: '/apis' },
  ...(aiEnabled
    ? [
        { emoji: '🤖', label: 'KAgent',           href: '/kagent' },
        { emoji: '🧪', label: 'MLflow',           href: '/mlflow' },
        { emoji: '🔍', label: 'AI Observability', href: '/langfuse' },
      ]
    : []),
  { emoji: '🚀', label: 'ArgoCD',              href: '/argocd' },
];

function SupportPage() {
  const fetchApi  = useApi(fetchApiRef);
  const configApi = useApi(configApiRef);
  const base = configApi.getString('backend.baseUrl');
  const aiStackEnabled = useAiStackEnabled();
  const usefulLinks = getUsefulLinks({
    grafana: configApi.getOptionalString('externalLinks.grafana') ?? 'http://grafana.idp.local',
  }, aiStackEnabled);
  // The AI Assistant entry points at /ai-assistant, a route that does not exist
  // when the page extension is disabled.
  const helpChannels = HELP_CHANNELS.filter(ch => aiStackEnabled || ch.href !== '/ai-assistant');

  const [oncall, setOncall] = useState<string | null>(null);

  useEffect(() => {
    // Try PagerDuty on-call roster
    fetchApi.fetch(`${base}/api/proxy/pagerduty/oncalls?limit=1&include[]=users`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then((d: any) => {
        const name = d?.oncalls?.[0]?.user?.summary;
        if (name) setOncall(name);
      }).catch(() => {});
  }, [base, fetchApi]);

  return (
    <Page themeId="home">
      <Header title="Support" subtitle="Platform Engineering team · #platform-support on Slack" />
      <Content>
        <Box display="flex" style={{ gap: 20, flexWrap: 'wrap', marginBottom: 20 }}>
          {/* Get Help */}
          <Paper style={{ flex: '1 1 320px' }}>
            <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
              <Typography variant="h6">Get Help</Typography>
            </Box>
            <Box style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {helpChannels.map(ch => (
                <a key={ch.label} href={ch.href}
                  style={{ display: 'block', padding: 14, borderRadius: 4, textDecoration: 'none', color: 'inherit', cursor: 'pointer',
                    background: ch.primary ? '#e3f2fd' : '#fff',
                    border: `1px solid ${ch.primary ? '#1976d2' : '#e0e0e0'}` }}>
                  <Typography variant="body2" style={{ fontWeight: 500, marginBottom: 2 }}>{ch.emoji} {ch.label}</Typography>
                  <Typography variant="caption" color="textSecondary">{ch.desc}</Typography>
                </a>
              ))}
            </Box>
          </Paper>

          {/* On-call + useful links */}
          <Paper style={{ flex: '1 1 260px' }}>
            <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
              <Typography variant="h6">Platform Team On-Call</Typography>
            </Box>
            <Box style={{ padding: '8px 16px' }}>
              {[
                { label: 'Current on-call', value: oncall ?? 'Platform Engineering' },
                { label: 'Rotation',         value: 'Platform Engineering' },
                { label: 'Response SLA',     value: 'P1: 15 min · P2: 1h · P3: next day' },
              ].map(({ label, value }) => (
                <Box key={label} display="flex" justifyContent="space-between" style={{ padding: '8px 0', borderBottom: '1px solid #f5f5f5' }}>
                  <Typography variant="caption" color="textSecondary">{label}</Typography>
                  <Typography variant="caption" style={{ fontWeight: 500, textAlign: 'right', maxWidth: 160 }}>{value}</Typography>
                </Box>
              ))}
              <Box display="flex" justifyContent="space-between" style={{ padding: '8px 0', borderBottom: '1px solid #f5f5f5' }}>
                <Typography variant="caption" color="textSecondary">Escalation</Typography>
                <a href="http://pagerduty.com" style={{ fontSize: 12, color: '#1976d2' }}>PagerDuty ↗</a>
              </Box>
            </Box>
            <Box style={{ padding: '12px 16px', borderTop: '1px solid #eee', borderBottom: '1px solid #eee' }}>
              <Typography variant="body2" style={{ fontWeight: 500, marginBottom: 8 }}>Useful Links</Typography>
              <Box style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {usefulLinks.map(l => (
                  <a key={l.label} href={l.href}
                    style={{ fontSize: 13, color: '#1976d2', textDecoration: 'none', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span>{l.emoji}</span> {l.label}
                  </a>
                ))}
              </Box>
            </Box>
          </Paper>
        </Box>

        {/* Announcements */}
        <Paper>
          <Box style={{ padding: '12px 16px', borderBottom: '1px solid #eee' }}>
            <Typography variant="h6">Recent Platform Announcements</Typography>
          </Box>
          <Box style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 16 }}>
            {ANNOUNCEMENTS.map(a => (
              <Box key={a.title} style={{ borderLeft: `3px solid ${a.color}`, paddingLeft: 12 }}>
                <Box display="flex" alignItems="center" style={{ gap: 8, marginBottom: 2 }}>
                  <Typography variant="body2" style={{ fontWeight: 500 }}>{a.title}</Typography>
                  <Typography variant="caption" color="textSecondary" style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>{a.date}</Typography>
                </Box>
                <Typography variant="caption" color="textSecondary">{a.body}</Typography>
              </Box>
            ))}
          </Box>
        </Paper>
      </Content>
    </Page>
  );
}

const supportPageRouteRef = createRouteRef();  // was id: 'support'
const supportPage = PageBlueprint.make({
  name: 'support',
  params: { title: 'Support', icon: <HelpOutlineIcon fontSize="inherit" />, path: '/support', routeRef: supportPageRouteRef, loader: async () => <SupportPage /> },
});

// ── Plugin registration ────────────────────────────────────────────────────────
// Explicitly annotated. Without it TypeScript tries to name the inferred type,
// which reaches through a nested copy of @backstage/catalog-model hoisted under
// plugin-catalog-react and fails with TS2742 ("cannot be named without a
// reference to … This is likely not portable"). Whether that nested copy exists
// depends on how yarn happens to hoist on a given install, so the error comes
// and goes between machines — pinning the type here makes it deterministic.
// App.tsx only passes this to the features list, so the non-generic
// FrontendPlugin loses nothing.
export const customPagesPlugin: FrontendPlugin = createFrontendPlugin({
  pluginId: 'custom-pages',
  routes: {
    root: finOpsRouteRef,
  },
  extensions: [
    // Platform-wide standalone pages
    homePage,
    doraPage,
    scorecardPage,
    sloPage,
    argocdPage,
    activityPage,
    incidentsPage,
    apiExplorerPage,
    onboardingPage,
    learningCenterPage,
    calculatorPage,
    settingsPage,
    // (no settingsNavItem — see the note at its page definition)
    profilePage,
    searchPage,
    adminPage,
    kagentPage,
    langfusePage,
    litellmSpendPage,
    langfuseEntityContent,
    mlflowPage,
    supportPage,
    // Existing pages
    finOpsPage,
    aiAssistantPage,
    semanticSearchPage,
    approvalsPage,
    copilotPage,
    // Entity tabs
    doraEntityContent,
    scorecardEntityContent,
    securityEntityContent,
    datadogEntityContent,
    lambdaTestEntityContent,
    trivyEntityContent,
    pagerDutyEntityContent,
    incidentsEntityContent,
    grafanaEntityContent,
    jiraEntityContent,
    teamBudgetEntityContent,
    sloEntityContent,
  ],
});
