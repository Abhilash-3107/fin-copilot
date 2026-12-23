import { useEffect, useState } from 'react'
import { api } from '../lib/api.js'
import { Card, InlineError, Skeleton } from './ui'
import { count } from '../lib/plural.js'

// One name per pipeline stage. A stage is told apart by its label and its place in the
// funnel, not by a colour of its own: the whole screen has one hue.
const STAGE_LABEL = {
  user_rule: 'Your rule',
  rule: 'Rule',
  learned_rule: 'Learned rule',
  rag_direct: 'RAG direct',
  rag_knn: 'RAG kNN',
  rag_prompted: 'RAG prompted',
  llm: 'Plain LLM',
}

function pct(x) {
  return x == null ? '-' : `${Math.round(x * 100)}%`
}

// A stacked bar per stage: auto-accepted vs routed-to-review, widths proportional
// to the whole corpus so the row lengths read as coverage.
function StageFunnel({ funnel, total }) {
  if (!funnel.length) return null
  return (
    <div className="space-y-2">
      {funnel.map(s => {
        const widthPct = total ? (s.count / total) * 100 : 0
        const reviewFrac = s.count ? s.review / s.count : 0
        return (
          <div key={s.stage} className="flex items-center gap-3 text-sm">
            <span className="w-28 shrink-0 text-muted">{STAGE_LABEL[s.stage] ?? s.stage}</span>
            <div className="flex h-5 flex-1 overflow-hidden rounded-control bg-raised" title={`${s.count} total`}>
              <div className="flex h-full items-center" style={{ width: `${widthPct}%` }}>
                <div className="h-full bg-chart-1" style={{ width: `${(1 - reviewFrac) * 100}%` }} />
                <div className="h-full bg-chart-1 opacity-30" style={{ width: `${reviewFrac * 100}%` }} />
              </div>
            </div>
            <span className="num w-24 shrink-0 text-right text-ink">
              {s.count}
              <span className="text-muted"> ({s.review} rev)</span>
            </span>
          </div>
        )
      })}
    </div>
  )
}

// A binned histogram over [0,1] with vertical threshold markers. Bars below any
// threshold line are dimmed so the "would auto-accept / would clear the gate"
// split is visible at a glance. A marker's `line` is its border class.
function ThresholdHistogram({ hist, markers }) {
  if (!hist || hist.n === 0) return null
  const max = Math.max(...hist.counts, 1)
  const binW = 1 / hist.bins
  return (
    <div>
      <div className="relative flex h-24 items-end gap-px">
        {hist.counts.map((c, i) => {
          const binMid = (i + 0.5) * binW
          // Dim a bar if it sits left of the *highest* marker (i.e. below the gate).
          const gate = Math.max(...markers.map(m => m.value))
          const belowGate = binMid < gate
          return (
            <div
              key={i}
              className={`flex-1 rounded-t-control bg-chart-1 ${belowGate ? 'opacity-30' : 'opacity-85'}`}
              style={{ height: `${(c / max) * 100}%`, minHeight: c > 0 ? '2px' : '0' }}
              title={`${(i * binW).toFixed(2)}–${((i + 1) * binW).toFixed(2)}: ${c}`}
            />
          )
        })}
        {/* Threshold marker lines, positioned by fraction across the [0,1] axis */}
        {markers.map(m => (
          <div
            key={m.label}
            className={`pointer-events-none absolute bottom-0 top-0 border-l-2 border-dashed ${m.line}`}
            style={{ left: `${m.value * 100}%` }}
          />
        ))}
      </div>
      {/* Axis + marker legend */}
      <div className="num mt-1 flex justify-between text-sm text-muted">
        <span>0.0</span>
        <span>0.5</span>
        <span>1.0</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
        {markers.map(m => (
          <span key={m.label} className="flex items-center gap-1 text-sm">
            <span className={`inline-block w-3 border-t-2 border-dashed ${m.line}`} />
            <span className="text-muted">{m.label}</span>
            <span className="num text-muted">{m.value.toFixed(2)}</span>
          </span>
        ))}
      </div>
      <p className="mt-1 text-sm text-muted">{count(hist.n, 'annotation')} with this signal</p>
    </div>
  )
}

function NearMissList({ title, items, band, gate, valueKey, gateLabel }) {
  if (!items.length) return null
  return (
    <div>
      <h3 className="mb-1.5 text-sm font-medium text-muted">
        {title} ({items.length})
      </h3>
      <p className="mb-2 text-sm text-muted">
        Within {band.toFixed(2)} of {gateLabel} ({gate.toFixed(2)}) - lowering that
        threshold slightly would flip these.
      </p>
      <div className="space-y-1">
        {items.map(m => (
          <div key={m.transaction_id} className="flex items-center justify-between gap-3 text-sm">
            <span className="truncate text-muted">
              <span className="text-ink">{m.category}</span>
              <span> · {m.source}</span>
              {m.raw_description && <span> · {m.raw_description.slice(0, 44)}</span>}
            </span>
            <span className="num shrink-0 text-ink">{Number(m[valueKey]).toFixed(3)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// Dev-mode only: run-level aggregation over stored reasoning traces. Shows where
// the corpus sits relative to the pipeline's thresholds (stage mix, similarity /
// confidence distributions, near-miss candidates) - the view that informs how the
// knobs might be set, complementing the per-annotation "Why this annotation?" panel.
// `threshold` (optional) previews a candidate review bar: it's passed to the
// endpoint so the review rate, confidence histogram marker, and near-miss lists
// recompute live as the Settings slider moves, without persisting the value.
export default function RunSummary({ threshold }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const qs = threshold != null ? `?threshold=${threshold}` : ''
    setError(null)
    api.get(`/annotations/run-summary${qs}`)
      .then(setData)
      .catch(e => {
        // 404 = dev mode off; the section just won't render (parent gates it too).
        if (e.status !== 404) setError(e)
      })
      .finally(() => setLoading(false))
  }, [threshold, attempt])

  if (loading) {
    return <div className="p-5"><Skeleton lines={3} label="Loading run summary" /></div>
  }
  if (error) {
    return <InlineError what="the run summary" error={error} onRetry={() => setAttempt(n => n + 1)} className="m-3" />
  }
  if (!data || data.total === 0) {
    return (
      <p className="px-5 py-4 text-sm text-muted">
        No annotated transactions yet. Run auto-annotate to populate this.
      </p>
    )
  }

  const simMarkers = [
    { label: 'novelty floor', value: data.similarity.thresholds.rag_similarity_floor, line: 'border-muted' },
    { label: 'RAG-direct', value: data.similarity.thresholds.rag_direct_threshold, line: 'border-ink' },
  ]
  const confMarkers = [
    { label: 'review threshold', value: data.confidence.thresholds.confidence_threshold, line: 'border-warning' },
  ]

  return (
    <div className="space-y-6 px-5 py-5">
      {/* Headline */}
      <div className="flex flex-wrap items-baseline gap-4">
        <span className="num text-2xl font-medium text-ink">{data.total}</span>
        <span className="text-sm text-muted">annotated</span>
        <span className="num text-sm text-ink">
          {data.auto_accepted_count} auto-accepted · {data.review_count} to review
        </span>
        <span className="num ml-auto text-sm text-muted">
          {pct(data.review_rate)} review rate
        </span>
      </div>

      {data.truncated && (
        <p className="text-sm text-muted">
          Showing the most recent {data.scan_cap.toLocaleString()} annotations; older
          ones are excluded from these aggregates.
        </p>
      )}

      {/* Stage funnel */}
      <div>
        <h3 className="mb-2.5 text-sm font-medium text-muted">
          Stage funnel
          <span className="ml-2 font-normal">solid = auto-accepted, faded = routed to review</span>
        </h3>
        <StageFunnel funnel={data.stage_funnel} total={data.total} />
      </div>

      {/* Distributions */}
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
        <div>
          <h3 className="mb-2 text-sm font-medium text-muted">RAG best-similarity</h3>
          <ThresholdHistogram hist={data.similarity} markers={simMarkers} />
        </div>
        <div>
          <h3 className="mb-2 text-sm font-medium text-muted">Final confidence</h3>
          <ThresholdHistogram hist={data.confidence} markers={confMarkers} />
        </div>
      </div>

      {/* Near-miss candidates */}
      {(data.near_miss_confidence.length > 0 || data.near_miss_similarity.length > 0) && (
        <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
          <NearMissList
            title="Near auto-accept"
            items={data.near_miss_confidence}
            band={data.near_miss_band}
            gate={data.confidence_threshold}
            valueKey="confidence"
            gateLabel="the review threshold"
          />
          <NearMissList
            title="Near RAG-direct"
            items={data.near_miss_similarity}
            band={data.near_miss_band}
            gate={data.similarity.thresholds.rag_direct_threshold}
            valueKey="best_similarity"
            gateLabel="the RAG-direct threshold"
          />
        </div>
      )}
    </div>
  )
}

// Settings > Categorising in developer mode: the run summary with its heading. The
// words here are the machinery's own, which is why this file is on the
// vocabulary guard's developer-mode list.
export function DeveloperInsights({ threshold }) {
  return (
    <section aria-labelledby="dev-insights-title">
      <h2 id="dev-insights-title" className="mb-1 text-base font-medium text-ink">Auto-categorization insights</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        Where your annotated transactions sit relative to the pipeline's thresholds:
        which stage decided each, how the similarity and confidence scores are
        distributed against their cutoffs, and the transactions sitting just below the
        review bar. The lists and review rate update live as you drag the slider.
      </p>
      <Card padded={false} className="overflow-hidden">
        <RunSummary threshold={threshold} />
      </Card>
    </section>
  )
}
