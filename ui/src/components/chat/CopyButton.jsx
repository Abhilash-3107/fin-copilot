import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { IconButton } from '../ui'
import { useToast } from '../../contexts/ToastContext.jsx'
import { copyText } from './copy.js'

export default function CopyButton({ label, text, className }) {
  const [copied, setCopied] = useState(false)
  const toast = useToast()
  const timer = useRef(null)
  useEffect(() => () => clearTimeout(timer.current), [])

  async function copy(event) {
    const button = event.currentTarget
    try {
      await copyText(typeof text === 'function' ? text() : text)
      button.focus()
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      toast?.("Couldn't copy that. Select the words and copy them.", 'error')
    }
  }

  return (
    <>
      <IconButton size="sm" variant="ghost" icon={copied ? Check : Copy} label={label} onClick={copy} className={className} />
      <span className="sr-only" role="status">{copied ? 'Copied' : ''}</span>
    </>
  )
}
