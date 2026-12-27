import { useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { isDraft, useChat } from '../contexts/ChatContext.jsx'
import { useSideMenu } from './useSideMenu.js'

export const askPath = key => (isDraft(key) ? '/ask' : `/ask/${key}`)

// Ask Solon from wherever the person is: the panel beside the page on a wide window, the full
// screen on a narrow one or when they are there already. A question given is sent.
export function useOpenAsk() {
  const { currentKey, openPanel, send } = useChat()
  const wide = useSideMenu()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  return useCallback(question => {
    if (question) send(question)
    if (wide && !/^\/ask(\/|$)/.test(pathname)) openPanel()
    else navigate(askPath(currentKey))
  }, [currentKey, openPanel, send, wide, pathname, navigate])
}
