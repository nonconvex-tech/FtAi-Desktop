import { useCallback, useEffect, useMemo, useState } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { AddableDevice, AddableDevices, ConnectedDevice, ConnectedDevices } from '@ftai/plugin-sdk-internal/app'
import { logger } from '@/lib/logger'
import { isPending } from '@/lib/sidebar-sessions'
import type { RemoteDevice } from '@/services/remote-devices.service'
import { deviceErrorKey, deviceIssues, needsVerification } from '@/lib/remote-device-status'
import { openDeviceChat } from '@/stores/react/device-chats'
import { useApplication } from './useApplication'
import { useCoreMessages } from './useCoreMessages'
import { useRemoteDevicesState, useSessionStates } from './useSessionStates'
import { deviceDisplayName } from './useRemoteDevice'
import { useShell } from './useShell'

/**
 * 设备中心「我连接的设备」一段：设备清单与连接状态在核心，经内部接口交给
 * 远程控制插件。失败原因按核心的错误码文案翻好再给，插件不必再维护一份错误码表；待处理数与侧栏组头的聚合同一套判定。
 */
export function usePluginConnectedDevices(): ConnectedDevices {
  const app = useApplication(),
    shell = useShell(),
    { t, locale } = useCoreMessages(),
    // t 的引用不随语言变，失败原因与「未命名设备」要跟着语言重算
    language = locale()
  const remote = app.remoteDevices
  const devices = useRemoteDevicesState(app, (state) => state.devices)
  const supported = useRemoteDevicesState(app, (state) => state.supported) === true
  const loadFailed = useRemoteDevicesState(app, (state) => state.loadFailed)
  // 远程设备上可见的会话与项目：只取「id 与设备」拼成的签名，正文流不触发重算。
  // 签名是字符串，选择器每次返回的值可以直接比较，不需要自定义相等函数。
  const placed = useStore(app.workspace.store, (state) =>
    app.workspace.visibleIds(state.sessions).flatMap((id) => {
      const device = state.sessions.get(id)?.device
      return device === undefined ? [] : [`${id}\t${device}`]
    }).join('\n')
  )
  const sessions = useMemo(() => (placed ? placed.split('\n').map((line) => line.split('\t') as [string, string]) : []), [placed])
  const projectDevices = useStore(app.workspace.store, useShallow((state) =>
    state.projects.flatMap((project) => (project.device === undefined ? [] : [project.device]))
  ))
  const ids = useMemo(() => sessions.map(([id]) => id), [sessions])
  const states = useSessionStates(app, shell, ids)
  const actions = useMemo(
    () => ({
      add: () => shell.sidebar.openAddDevice(),
      addServer: () => shell.sidebar.openAddServer(),
      // 身份没核对上的重连多少次都一样，先打开应用的确认框
      retry(id: string) {
        const status = remote?.store.getState().devices.find((device) => device.serverId === id)?.status
        if (status && needsVerification(status)) shell.sidebar.openPairing(id)
        else remote?.retry(id)
      },
      // 与侧栏同一个确认框，确认与结果提示都在应用里
      remove: (id: string) => shell.sidebar.removeDevice(id),
      reload: () => remote?.reload(),
      openChat: (id: string) => openDeviceChat(app, shell, id),
      openProject(id: string) {
        shell.sidebar.openRemoteProject(id)
      },
      newChat(id: string) {
        shell.sidebar.newChat(null, id)
      }
    }),
    [app, shell, remote]
  )
  const list = useMemo(
    () =>
      devices.map((device): ConnectedDevice => {
        const status = device.status
        const deviceSessions = sessions.filter(([, on]) => on === device.serverId)
        const pending = deviceSessions.filter(([id]) => {
          const state = states.get(id)
          return !!state && !state.offline && isPending(state.status)
        }).length
        const projectCount = projectDevices.filter((on) => on === device.serverId).length
        const hostInfo = device.hostInfo ?? null
        return {
          id: device.serverId,
          name: deviceDisplayName(device, devices, t),
          os: hostInfo?.os || device.os,
          arch: hostInfo?.arch || '',
          appVersion: device.appVersion ?? null,
          localIp: hostInfo?.localIp ?? null,
          unattended: hostInfo?.unattended ?? false,
          // 没连上时记着的是上次连接时的，可能已经处理过了
          issues: status.kind === 'ready' && hostInfo ? deviceIssues(hostInfo) : [],
          connectedAt: device.connectedAt ?? null,
          projectCount,
          sessionCount: deviceSessions.length,
          status:
            status.kind === 'failed'
              ? {
                  kind: 'failed',
                  reason: t(deviceErrorKey(status.code, { os: device.os, unattended: hostInfo?.unattended })),
                  retrying: status.retrying,
                  ...(status.retryAt === undefined ? {} : { retryAt: status.retryAt })
                }
              : status.kind === 'ready'
                ? { kind: 'ready' }
                : status,
          pending
        }
      }),
    [devices, sessions, projectDevices, states, t, language]
  )
  const canAddServer = Boolean(app.serverSetup)
  return useMemo(
    () => ({ supported: supported && !!remote, canAddServer, devices: list, loadFailed, ...actions }),
    [supported, remote, canAddServer, list, loadFailed, actions]
  )
}

/**
 * 同账号下可以添加的设备：同账号登记、不是这台电脑也还没加过的（在线在前、离线在后）。
 * 挂上时读一次，加过的设备变化（刚加了一台）时重读；读失败时报「读不出来」并可以重读，不当成没有。
 */
export function usePluginAddableDevices(): AddableDevices {
  const app = useApplication(),
    shell = useShell(),
    { t } = useCoreMessages()
  const remote = app.remoteDevices
  const signedIn = useStore(app.identity, (state) => Boolean(state.account?.user))
  const added = useRemoteDevicesState(app, useShallow((state) => state.devices.map((device) => device.serverId)))
  const [candidates, setCandidates] = useState<readonly RemoteDevice[] | null>(null),
    [failed, setFailed] = useState(false),
    [adding, setAdding] = useState<string | null>(null),
    [deleting, setDeleting] = useState<string | null>(null),
    [generation, setGeneration] = useState(0)
  useEffect(() => {
    // 未登录时不请求同账号设备列表，静默降级为空列表，避免出现「无法加载当前账号下的设备」。
    if (!remote || !signedIn) {
      setCandidates([])
      setFailed(false)
      return
    }
    let current = true
    setCandidates(null)
    setFailed(false)
    remote
      .candidates()
      .then((devices) => { if (current) setCandidates(devices) })
      .catch((error) => {
        logger.warn('[react:device-center] reading addable devices failed', error)
        if (current) setFailed(true)
      })
    return () => { current = false }
  }, [remote, signedIn, added, generation])
  const add = useCallback(
    (id: string) => {
      const device = candidates?.find((candidate) => candidate.serverId === id)
      if (!device || adding !== null || deleting !== null) return
      setAdding(id)
      // 失败由侧栏的添加统一提示；无论成败都放开，之后能再点
      void shell.sidebar.addDevice(device).finally(() => setAdding(null))
    },
    [candidates, shell, adding, deleting]
  )
  const deleteDevice = useCallback(
    async (id: string): Promise<boolean> => {
      const device = candidates?.find((candidate) => candidate.serverId === id)
      if (!remote || !device || device.online || adding !== null || deleting !== null) return false
      setDeleting(id)
      try {
        await remote.deleteServer(id)
        setCandidates((current) => current?.filter((candidate) => candidate.serverId !== id) ?? current)
        return true
      } catch (error) {
        logger.warn('[react:device-center] deleting offline device failed', error)
        return false
      } finally {
        setDeleting(null)
      }
    },
    [candidates, remote, adding, deleting]
  )
  const reload = useCallback(() => setGeneration((value) => value + 1), [])
  const devices = useMemo(
    () =>
      candidates?.map(
        (device): AddableDevice => ({
          id: device.serverId,
          name: deviceDisplayName(device, candidates, t),
          os: device.os,
          arch: device.arch,
          appVersion: device.appVersion,
          online: device.online,
          lastOnlineAt: device.lastOnlineAt
        })
      ) ?? null,
    [candidates, t]
  )
  return useMemo(() => ({ devices, failed, adding, deleting, add, deleteDevice, reload }), [devices, failed, adding, deleting, add, deleteDevice, reload])
}
