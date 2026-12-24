import { useCallback, useEffect, useId, useState } from 'react'
import { Copy } from 'lucide-react'
import { Button, Card, InlineError, Skeleton } from './ui'
import ConfirmDialog from './ConfirmDialog.jsx'
import PermissionList from './PermissionList.jsx'
import { useApprovals } from '../contexts/ApprovalsContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { api } from '../lib/api.js'
import { couldnt } from '../lib/errors.js'
import { useLoad } from '../lib/useLoad.js'

const MODES = [
  { value: 'off', label: 'Off', hint: 'No assistant can connect.' },
  { value: 'read', label: 'Read', hint: 'An assistant can look things up. It cannot change anything.' },
  { value: 'change', label: 'Read and change', hint: 'An assistant can also ask to make changes, and they wait for your approval.' },
]

const VARIABLE = 'FINANCE_COPILOT_MCP_TOKEN'
const json = value => JSON.stringify(value, null, 2)

// How each app is told where to connect. With the token on screen it is written in; later
// its place is held. `${...}` in the text is the app's own way of naming a variable.
export const CLIENTS = [
  {
    name: 'Claude Code',
    where: token => (token ? 'Run this in a terminal.' : 'Run this in a terminal, with your token in place of <token>.'),
    snippet: (address, token) => `claude mcp add --transport http --scope user finance-copilot ${address} \\
  --header "Authorization: Bearer ${token ?? '<token>'}"`,
  },
  {
    name: 'Codex',
    where: token => `Add this to ~/.codex/config.toml${token ? '.' : `, with your token in the environment variable ${VARIABLE}.`}`,
    snippet: (address, token) => [
      '[mcp_servers.finance-copilot]',
      `url = "${address}"`,
      token ? `http_headers = { Authorization = "Bearer ${token}" }` : `bearer_token_env_var = "${VARIABLE}"`,
      'default_tools_approval_mode = "writes"',
    ].join('\n'),
  },
  {
    name: 'Cursor',
    where: token => `Add this to ~/.cursor/mcp.json${token ? '.' : `, with your token in the environment variable ${VARIABLE}.`}`,
    snippet: (address, token) => json({
      mcpServers: {
        'finance-copilot': { url: address, headers: { Authorization: `Bearer ${token ?? `\${env:${VARIABLE}}`}` } },
      },
    }),
  },
]

function Code({ children }) {
  return (
    <pre className="whitespace-pre-wrap rounded-control bg-ground p-3 font-mono text-sm text-ink [overflow-wrap:anywhere]">
      <code>{children}</code>
    </pre>
  )
}

function CopyButton({ text, label }) {
  const toast = useToast()
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      toast('Copied', 'success')
    } catch {
      toast("Couldn't copy. Select the text and copy it yourself.", 'error')
    }
  }
  return <Button size="sm" icon={Copy} aria-label={label} onClick={copy}>Copy</Button>
}

// The token, while this view is open and only then: it is kept nowhere else.
function Connect({ address, token, onNewToken }) {
  const [asking, setAsking] = useState(false)
  const [making, setMaking] = useState(false)
  const [refused, setRefused] = useState(null)
  const titleId = useId()

  async function make() {
    if (making) return
    setMaking(true)
    setRefused(null)
    try {
      await onNewToken()
      setAsking(false)
    } catch (e) {
      setRefused(couldnt('make a new token', e))
    } finally {
      setMaking(false)
    }
  }

  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} className="mb-1 text-base font-medium text-ink">Connect an app</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        Each app needs the address and your token. Finance Copilot has to be running while you use it.
      </p>
      <Card className="space-y-5">
        <div>
          <h3 className="text-sm font-medium text-ink">Your token</h3>
          {token ? (
            <>
              <p className="mb-2 text-sm text-muted">It is shown only now. Copy it, or use one of the setups below.</p>
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1"><Code>{token}</Code></div>
                <CopyButton text={token} label="Copy token" />
              </div>
              <p className="mt-2 text-sm text-warning">
                The setups below hold your token. A file you paste one into then holds a secret: do not share it.
              </p>
            </>
          ) : (
            <p className="mb-2 max-w-xl text-sm text-muted">
              It was shown once, when it was made. If you no longer have it, make a new one.
            </p>
          )}
          <Button size="sm" className="mt-2" onClick={() => { setRefused(null); setAsking(true) }}>Make a new token</Button>
        </div>
        {CLIENTS.map(client => {
          const text = client.snippet(address, token)
          return (
            <section key={client.name} aria-label={`Setup for ${client.name}`} className="border-t border-rule pt-4">
              <div className="mb-2 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="text-sm font-medium text-ink">{client.name}</h3>
                  <p className="text-sm text-muted [overflow-wrap:anywhere]">{client.where(token)}</p>
                </div>
                <CopyButton text={text} label={`Copy setup for ${client.name}`} />
              </div>
              <Code>{text}</Code>
            </section>
          )
        })}
      </Card>
      <ConfirmDialog
        open={asking}
        danger
        title="Make a new token?"
        description="The old one stops working at once. Each app that used it needs the new one."
        confirmLabel="Make a new token"
        confirmDisabled={making}
        error={refused}
        onConfirm={make}
        onCancel={() => setAsking(false)}
      />
    </section>
  )
}

function OtherApps() {
  const toast = useToast()
  const { setMode } = useApprovals()
  const { data, error, reload, setData } = useLoad(useCallback(() => api.get('/assistant'), []))
  const [token, setToken] = useState(null)
  const [saving, setSaving] = useState(false)
  const titleId = useId()

  // Turned off from anywhere, the token is no longer good for anything.
  const mode = data?.mode
  useEffect(() => {
    if (!mode) return
    if (mode === 'off') setToken(null)
    setMode(mode)
  }, [mode, setMode])

  function took({ token: fresh, ...status }) {
    setData(status)
    if (fresh) setToken(fresh)
  }

  async function choose(value) {
    if (saving) return
    setSaving(true)
    try {
      took(await api.put('/assistant/mode', { mode: value }))
    } catch (e) {
      toast(couldnt('change that', e), 'error')
      reload()
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <section aria-labelledby={titleId}>
        <h2 id={titleId} className="mb-1 text-base font-medium text-ink">Assistant apps</h2>
        <p className="mb-3 max-w-xl text-sm text-muted">
          Let an app such as Claude Code, Codex or Cursor use what is here. Your app only answers
          programs on this computer. What an assistant reads here goes to the company that runs its model.
        </p>
        {error ? (
          <InlineError what="your assistant settings" error={error} onRetry={reload} />
        ) : data == null ? (
          <Skeleton lines={3} label="Loading your assistant settings" />
        ) : (
          <Card>
            {data.unavailable_reason && <p className="mb-2 max-w-xl text-base text-ink">{data.unavailable_reason}</p>}
            <div role="group" aria-label="What an assistant can do">
              {MODES.map(option => {
                const off = !data.available && option.value !== 'off'
                return (
                  <label
                    key={option.value}
                    className="flex cursor-pointer items-start gap-3 border-b border-rule py-3 has-[:disabled]:cursor-not-allowed has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent pointer-coarse:min-h-11"
                  >
                    <input
                      type="radio"
                      name="assistant_mode"
                      checked={data.mode === option.value}
                      disabled={off}
                      // Not disabled while saving: that would drop the focus of someone using the keys.
                      onChange={() => choose(option.value)}
                      className="mt-1 size-4 shrink-0 accent-accent"
                    />
                    <span>
                      <span className={off ? 'block text-base text-muted' : 'block text-base text-ink'}>{option.label}</span>
                      <span className="mt-0.5 block text-sm text-muted">{option.hint}</span>
                    </span>
                  </label>
                )
              })}
            </div>
            <p className="mt-3 max-w-xl text-sm text-muted">
              Your assistant app may ask you first, and Finance Copilot still asks here before a change,
              unless you have chosen Always allow for that kind. Approval covers what an assistant does
              through this connection. An assistant that can run commands on your computer could change
              your files without asking here.
            </p>
          </Card>
        )}
      </section>
      {data && data.mode !== 'off' && data.available && data.address && (
        <Connect
          address={data.address}
          token={token}
          onNewToken={async () => took(await api.post('/assistant/token'))}
        />
      )}
    </>
  )
}

export default function AssistantSettings() {
  return (
    <div className="space-y-8">
      <OtherApps />
      {/* The app's own chat adds its section here (R9). */}
      <PermissionList />
    </div>
  )
}
