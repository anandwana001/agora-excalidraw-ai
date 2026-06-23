import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import AgoraRTC, {
  AgoraRTCProvider,
  RemoteUser,
  useClientEvent,
  useJoin,
  useLocalMicrophoneTrack,
  usePublish,
  useRemoteUsers,
  useRTCClient,
} from "agora-rtc-react";

import {
  AgoraVoiceAI,
  AgoraVoiceAIEvents,
  ChatMessageType,
  TranscriptHelperMode,
  TurnStatus,
  type AgentTranscription,
  type TranscriptHelperItem,
  type UserTranscription,
} from "agora-agent-client-toolkit";

import { DEFAULT_AGENT_UID } from "../lib/agora";
import { type SelectionSummary } from "../lib/agora-context";

import type { AgentState } from "agora-agent-client-toolkit";
import type { UID } from "agora-rtc-react";
import type { RTMClient } from "agora-rtm";

type AgoraTokenData = {
  token: string;
  uid: string;
  channel: string;
  agentId?: string;
};

type SessionState = {
  agoraData: AgoraTokenData;
  rtmClient: RTMClient;
  selectionImage?: {
    base64: string;
  } | null;
};

type RequestTraceItem = {
  id: string;
  label: string;
  detail: string;
  kind: "request" | "response" | "info" | "error";
  timestamp: number;
  previewBase64?: string | null;
};

type TranscriptItem = TranscriptHelperItem<
  Partial<UserTranscription | AgentTranscription>
>;

type AgoraRailProps = {
  selectionSummary: SelectionSummary | null;
  captureSelectionImage: () => Promise<{ base64: string } | null>;
};

type AgoraRtcWithParameters = typeof AgoraRTC & {
  setParameter?: (key: string, value: unknown) => void;
};

function formatTime(createdAt?: number) {
  if (!createdAt) {
    return null;
  }
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(createdAt));
}

function normalizeTranscriptSpacing(text: string) {
  return text
    .replace(/([.!?])([A-Za-z])/g, "$1 $2")
    .replace(/,([A-Za-z])/g, ", $1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function normalizeTimestampMs(timestamp: number) {
  return timestamp > 1e12 ? timestamp : timestamp * 1000;
}

function toMessageItem(item: TranscriptItem) {
  return {
    turn_id: item.turn_id,
    uid: Number(item.uid) || 0,
    text: typeof item.text === "string" ? item.text : "",
    status: item.status,
    createdAt:
      typeof item._time === "number"
        ? normalizeTimestampMs(item._time)
        : undefined,
  };
}

function getMessageList(transcript: TranscriptItem[]) {
  return transcript
    .filter((item) => item.status !== TurnStatus.IN_PROGRESS)
    .map(toMessageItem);
}

function getCurrentInProgressMessage(transcript: TranscriptItem[]) {
  const item = transcript.find(
    (entry) => entry.status === TurnStatus.IN_PROGRESS,
  );
  return item ? toMessageItem(item) : null;
}

export const AgoraRail = React.memo(
  ({ selectionSummary, captureSelectionImage }: AgoraRailProps) => {
  const hasCredentials = Boolean(
    import.meta.env.VITE_PUBLIC_AGORA_APP_ID &&
      import.meta.env.VITE_PUBLIC_AGORA_APP_ID.length > 0,
  );
  const [session, setSession] = useState<SessionState | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agentJoinError, setAgentJoinError] = useState(false);
  const [requestTrace, setRequestTrace] = useState<RequestTraceItem[]>([]);

  const rtcClientRef = useRef<ReturnType<typeof AgoraRTC.createClient> | null>(
    null,
  );
  if (!rtcClientRef.current) {
    rtcClientRef.current = AgoraRTC.createClient({
      mode: "rtc",
      codec: "vp8",
    });
  }

  const handleStartSession = useCallback(async () => {
    if (!selectionSummary) {
      setError("Select content on the whiteboard first.");
      return;
    }

    if (!hasCredentials) {
      setError(
        "Missing Agora env vars. Set VITE_PUBLIC_AGORA_APP_ID and the server-side Agora certificate env vars.",
      );
      return;
    }

    setIsStarting(true);
    setError(null);
    setAgentJoinError(false);
    setRequestTrace([]);

    try {
      const agoraResponse = await fetch("/api/generate-agora-token");
      const responseData = (await agoraResponse.json()) as AgoraTokenData & {
        error?: string;
      };

      console.debug("[Agora] token response", {
        ok: agoraResponse.ok,
        channel: responseData.channel,
        uid: responseData.uid,
        hasToken: Boolean(responseData.token),
      });
      setRequestTrace((prev) => [
        ...prev,
        {
          id: `token-request-${Date.now()}`,
          label: "Token request",
          kind: "request",
          timestamp: Date.now(),
          detail: "GET /api/generate-agora-token",
        },
        {
          id: `token-response-${Date.now()}`,
          label: "Token response",
          kind: agoraResponse.ok ? "response" : "error",
          timestamp: Date.now(),
          detail: `status=${agoraResponse.status}, channel=${responseData.channel}, uid=${responseData.uid}, hasToken=${Boolean(responseData.token)}`,
        },
      ]);

      if (!agoraResponse.ok) {
        throw new Error(responseData.error ?? "Failed to generate Agora token");
      }

      const selectionImage = await captureSelectionImage();
      console.debug("[Agora] captured selection image", {
        present: Boolean(selectionImage?.base64),
        base64Length: selectionImage?.base64.length ?? 0,
        selectionCount: selectionSummary.items.length,
      });
      setRequestTrace((prev) => [
        ...prev,
        {
          id: `selection-capture-${Date.now()}`,
          label: "Captured image",
          kind: "info",
          timestamp: Date.now(),
          detail: [
            `singleImage=true`,
            `type=image/png`,
            `base64Length=${selectionImage?.base64.length ?? 0}`,
            `selectionItems=${selectionSummary.items.length}`,
            `selectionTitle=${selectionSummary.title}`,
          ].join(", "),
          previewBase64: selectionImage?.base64 ?? null,
        },
      ]);

      const invitePayload = {
        requester_id: responseData.uid,
        channel_name: responseData.channel,
        selection_summary: selectionSummary,
      };
      console.debug("[Agora] invite-agent request", invitePayload);
      setRequestTrace((prev) => [
        ...prev,
        {
          id: `invite-request-${Date.now()}`,
          label: "Invite agent request",
          kind: "request",
          timestamp: Date.now(),
          detail: `POST /api/invite-agent requester_id=${responseData.uid}, channel_name=${responseData.channel}, selection_summary.items=${selectionSummary.items.length}`,
        },
      ]);

      const [agentResponse, rtm] = await Promise.all([
        fetch("/api/invite-agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(invitePayload),
        })
          .then(async (res) => {
            console.debug("[Agora] invite-agent response", {
              ok: res.ok,
              status: res.status,
            });
            setRequestTrace((prev) => [
              ...prev,
              {
                id: `invite-response-${Date.now()}`,
                label: "Invite agent response",
                kind: res.ok ? "response" : "error",
                timestamp: Date.now(),
                detail: `status=${res.status}`,
              },
            ]);
            if (!res.ok) {
              setAgentJoinError(true);
              return null;
            }
            const json = (await res.json()) as { agent_id?: string };
            console.debug("[Agora] invite-agent payload", json);
            return json;
          })
          .catch((err) => {
            console.error("Failed to invite Agora agent:", err);
            setAgentJoinError(true);
            return null;
          }),
        (async () => {
          const { default: AgoraRTM } = await import("agora-rtm");
          const rtmClient: RTMClient = new AgoraRTM.RTM(
            import.meta.env.VITE_PUBLIC_AGORA_APP_ID!,
            responseData.uid,
          );
          await rtmClient.login({ token: responseData.token });
          await rtmClient.subscribe(responseData.channel);
          return rtmClient;
        })(),
      ]);

      setSession({
        agoraData: { ...responseData, agentId: agentResponse?.agent_id },
        rtmClient: rtm,
        selectionImage,
      });
      console.debug("[Agora] session ready", {
        channel: responseData.channel,
        agentId: agentResponse?.agent_id,
        selectionImage: Boolean(selectionImage?.base64),
      });
    } catch (startError) {
      console.error("Error starting Agora session:", startError);
      setRequestTrace((prev) => [
        ...prev,
        {
          id: `session-error-${Date.now()}`,
          label: "Session error",
          kind: "error",
          timestamp: Date.now(),
          detail:
            startError instanceof Error
              ? startError.message
              : "Failed to start conversation",
        },
      ]);
      setError("Failed to start conversation. Please try again.");
    } finally {
      setIsStarting(false);
    }
  }, [captureSelectionImage, hasCredentials, selectionSummary]);

  const handleEndSession = useCallback(async () => {
    if (session?.agoraData.agentId) {
      try {
        const response = await fetch("/api/stop-conversation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_id: session.agoraData.agentId }),
        });
        if (!response.ok) {
          console.error("Failed to stop agent:", await response.text());
        }
      } catch (stopError) {
        console.error("Error stopping Agora agent:", stopError);
      }
    }

    session?.rtmClient.logout().catch((logoutError) => {
      console.error("RTM logout error:", logoutError);
    });
    setSession(null);
    setRequestTrace([]);
  }, [session]);

  useEffect(() => {
    return () => {
      session?.rtmClient.logout().catch(() => {});
    };
  }, [session]);

  return (
    <aside
      className="agora-rail"
      aria-label="Agora control rail"
    >
      <div className="agora-rail__content">
        <header className="agora-rail__hero">
          <span className="agora-rail__eyebrow">Agora</span>
          <h2 className="agora-rail__title">Ask about the selection</h2>
          <p className="agora-rail__description">
            Select content on the whiteboard, then talk to Agora about the
            selected area. The transcript below grows as the conversation
            continues.
          </p>
        </header>

        <section className="agora-rail__card agora-rail__card--selection">
          <div className="agora-rail__section-head">
            <div>
              <p className="agora-rail__section-kicker">Current selection</p>
              <h3 className="agora-rail__section-title">
                {selectionSummary ? selectionSummary.title : "Nothing selected"}
              </h3>
            </div>
            <span className="agora-rail__status">
              {selectionSummary
                ? `${selectionSummary.count} item${
                    selectionSummary.count === 1 ? "" : "s"
                  }`
                : "Waiting"}
            </span>
          </div>

          <p className="agora-rail__section-copy">
            {selectionSummary
              ? selectionSummary.subtitle
              : "Pick one or more elements on the canvas. Agora will explain the selection as a single context."}
          </p>

          {selectionSummary ? (
            <div className="agora-rail__selection">
              {selectionSummary.focus === "math" &&
              selectionSummary.primaryText ? (
                <div className="agora-rail__selection-highlight">
                  {selectionSummary.primaryText}
                </div>
              ) : null}
              <div className="agora-rail__selection-list">
                {selectionSummary.items.map((item) => (
                  <div key={item.id} className="agora-rail__selection-item">
                    <span className="agora-rail__selection-item-title">
                      {item.description}
                    </span>
                    <span className="agora-rail__selection-item-meta">
                      {item.position} · {item.size}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>

        {error && (
          <section className="agora-rail__card agora-rail__card--error">
            <p className="agora-rail__section-kicker">Setup needed</p>
            <p className="agora-rail__section-copy">{error}</p>
          </section>
        )}

        {agentJoinError && (
          <section className="agora-rail__card agora-rail__card--error">
            <p className="agora-rail__section-kicker">Agent join warning</p>
            <p className="agora-rail__section-copy">
              The call can still start, but the agent did not join the channel
              yet.
            </p>
          </section>
        )}

        {session ? (
          <AgoraSession
            rtcClient={rtcClientRef.current}
            session={session}
            selectionSummary={selectionSummary}
            onEndSession={handleEndSession}
            requestTrace={requestTrace}
            onTrace={setRequestTrace}
          />
        ) : (
          <>
            <section className="agora-rail__card agora-rail__card--idle">
              <div className="agora-rail__section-head">
                <div>
                  <p className="agora-rail__section-kicker">Live transcript</p>
                  <h3 className="agora-rail__section-title">
                    Ready to listen
                  </h3>
                </div>
                <span className="agora-rail__status">
                  {isStarting ? "Starting" : "Ready"}
                </span>
              </div>

              <p className="agora-rail__section-copy">
                {selectionSummary
                  ? "Click the mic and ask, “tell me about it.”"
                  : "Select content first, then click the mic to begin."}
              </p>
            </section>

            <AgoraRailFooter
              agentMetrics={[]}
              canEndSession={false}
              isEnabled
              isLive={false}
              isStarting={isStarting}
              onEndSession={handleEndSession}
              onMicClick={handleStartSession}
              promptNote='Say: “tell me about it” or ask for a solution to the current whiteboard selection.'
            />
          </>
        )}
      </div>
    </aside>
  );
  },
);

function AgoraSession({
  rtcClient,
  session,
  selectionSummary,
  onEndSession,
  requestTrace,
  onTrace,
}: {
  rtcClient: ReturnType<typeof AgoraRTC.createClient> | null;
  session: SessionState;
  selectionSummary: SelectionSummary | null;
  onEndSession: () => void;
  requestTrace: RequestTraceItem[];
  onTrace: React.Dispatch<React.SetStateAction<RequestTraceItem[]>>;
}) {
  return (
    <AgoraRTCProvider client={rtcClient!}>
      <AgoraSessionBody
        session={session}
        selectionSummary={selectionSummary}
        onEndSession={onEndSession}
        requestTrace={requestTrace}
        onTrace={onTrace}
      />
    </AgoraRTCProvider>
  );
}

function AgoraSessionBody({
  session,
  selectionSummary,
  onEndSession,
  requestTrace,
  onTrace,
}: {
  session: SessionState;
  selectionSummary: SelectionSummary | null;
  onEndSession: () => void;
  requestTrace: RequestTraceItem[];
  onTrace: React.Dispatch<React.SetStateAction<RequestTraceItem[]>>;
}) {
  const client = useRTCClient();
  const agentUid =
    import.meta.env.VITE_PUBLIC_AGENT_UID ?? String(DEFAULT_AGENT_UID);
  const remoteUsers = useRemoteUsers();
  const [isEnabled, setIsEnabled] = useState(true);
  const [isAgentConnected, setIsAgentConnected] = useState(false);
  const [connectionState, setConnectionState] = useState("CONNECTING");
  const [agentState, setAgentState] = useState<AgentState | null>(null);
  const [rawTranscript, setRawTranscript] = useState<TranscriptItem[]>([]);
  const [agentMetrics, setAgentMetrics] = useState<
    { type: string; name: string; value: number; timestamp: number }[]
  >([]);
  const [isReady, setIsReady] = useState(false);
  const [joinedUID, setJoinedUID] = useState<UID>(0);
  const didSendSelectionImageRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const id = window.setTimeout(() => {
      if (!cancelled) {
        setIsReady(true);
      }
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(id);
      setIsReady(false);
    };
  }, []);

  const { localMicrophoneTrack } = useLocalMicrophoneTrack(isReady);
  const { isConnected: joinSuccess } = useJoin(
    {
      appid: import.meta.env.VITE_PUBLIC_AGORA_APP_ID!,
      channel: session.agoraData.channel,
      token: session.agoraData.token,
      uid: parseInt(session.agoraData.uid, 10),
    },
    isReady,
  );
  usePublish([localMicrophoneTrack]);

  useEffect(() => {
    if (joinSuccess && client?.uid !== undefined && client?.uid !== null) {
      setJoinedUID(client.uid);
    }
  }, [client, joinSuccess]);

  useEffect(() => {
    if (!client || !isReady) {
      return;
    }

    try {
      (AgoraRTC as AgoraRtcWithParameters).setParameter?.(
        "ENABLE_AUDIO_PTS",
        true,
      );
    } catch (error) {
      console.warn("Could not set ENABLE_AUDIO_PTS:", error);
    }
  }, [client, isReady]);

  useEffect(() => {
    if (!isReady) {
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const ai = await AgoraVoiceAI.init({
          rtcEngine: client,
          rtmConfig: { rtmEngine: session.rtmClient },
          renderMode: TranscriptHelperMode.TEXT,
          enableLog: true,
        });

        if (cancelled) {
          try {
            if (AgoraVoiceAI.getInstance() === ai) {
              ai.unsubscribe();
              ai.destroy();
            }
          } catch {
            /* noop */
          }
          return;
        }

        ai.on(AgoraVoiceAIEvents.TRANSCRIPT_UPDATED, (transcript) => {
          console.debug("[Agora] transcript updated", {
            entries: transcript.length,
            summary: transcript.map((item) => ({
              uid: item.uid,
              status: item.status,
              turnId: item.turn_id,
              textLength: typeof item.text === "string" ? item.text.length : 0,
              isAgent: item.uid?.toString?.() === agentUid,
            })),
          });
          setRawTranscript([...transcript]);
        });
        ai.on(AgoraVoiceAIEvents.AGENT_STATE_CHANGED, (_, event) => {
          console.debug("[Agora] agent state changed", event.state);
          setAgentState(event.state);
        });
        ai.on(AgoraVoiceAIEvents.AGENT_METRICS, (_, metrics) => {
          console.debug("[Agora] agent metrics", metrics);
          setAgentMetrics((prev) => [...prev, metrics].slice(-8));
        });
        ai.on(AgoraVoiceAIEvents.MESSAGE_SAL_STATUS, () => {
          // kept for parity with the reference app
        });
        ai.subscribeMessage(session.agoraData.channel);

        if (
          session.selectionImage &&
          !didSendSelectionImageRef.current &&
          session.selectionImage.base64
        ) {
          const selectionImage = session.selectionImage;
          didSendSelectionImageRef.current = true;
          const requestId = crypto.randomUUID();
          onTrace((prev) => [
            ...prev,
            {
              id: `send-image-request-${requestId}`,
              label: "Send image request",
              kind: "request",
              timestamp: Date.now(),
              detail: `POST sendImage(agentUid=${agentUid}, channel=${session.agoraData.channel}, messageType=image/png, uuid=${requestId}, base64Length=${selectionImage.base64.length})`,
              previewBase64: selectionImage.base64,
            },
          ]);
          try {
            console.debug("[Agora] sending selection image", {
              agentUid,
              channel: session.agoraData.channel,
              messageType: ChatMessageType.IMAGE,
              uuidPreview: "generated",
              base64Length: selectionImage.base64.length,
            });
            console.debug("[Agora] selection image input", {
              requestId,
              imageType: "image/png",
              base64Length: selectionImage.base64.length,
              selectionCount: selectionSummary?.items.length ?? 0,
              selectionTitle: selectionSummary?.title,
            });
            await ai.sendImage(agentUid, {
              messageType: ChatMessageType.IMAGE,
              uuid: requestId,
              base64: selectionImage.base64,
            });
            console.debug("[Agora] selection image sent");
            onTrace((prev) => [
              ...prev,
              {
                id: `send-image-response-${requestId}`,
                label: "Send image response",
                kind: "response",
                timestamp: Date.now(),
                detail: `sendImage resolved for uuid=${requestId}`,
              },
            ]);
          } catch (imageError) {
            console.error("Failed to send selection image:", imageError);
            onTrace((prev) => [
              ...prev,
              {
                id: `send-image-error-${requestId}`,
                label: "Send image error",
                kind: "error",
                timestamp: Date.now(),
                detail:
                  imageError instanceof Error
                    ? imageError.message
                    : "Failed to send selection image",
              },
            ]);
          }
        }
      } catch (voiceAiError) {
        console.error("[AgoraVoiceAI] init failed:", voiceAiError);
      }
    })();

    return () => {
      cancelled = true;
      try {
        const ai = AgoraVoiceAI.getInstance();
        if (ai) {
          ai.unsubscribe();
          ai.destroy();
        }
      } catch {
        /* noop */
      }
    };
  }, [
    client,
    isReady,
    joinSuccess,
    agentUid,
    session.agoraData.channel,
    session.selectionImage,
    session.rtmClient,
  ]);

  useEffect(() => {
    didSendSelectionImageRef.current = false;
  }, [session.agoraData.channel]);

  useClientEvent(client, "user-joined", (user) => {
    if (user.uid.toString() === agentUid) {
      setIsAgentConnected(true);
    }
  });

  useClientEvent(client, "user-left", (user) => {
    if (user.uid.toString() === agentUid) {
      setIsAgentConnected(false);
    }
  });

  useClientEvent(client, "connection-state-change", (curState) => {
    setConnectionState(curState);
  });

  useEffect(() => {
    setIsAgentConnected(
      remoteUsers.some((user) => user.uid.toString() === agentUid),
    );
  }, [agentUid, remoteUsers]);

  useClientEvent(client, "token-privilege-will-expire", async () => {
    try {
      const [rtcResponse, rtmResponse] = await Promise.all([
        fetch(
          `/api/generate-agora-token?channel=${encodeURIComponent(
            session.agoraData.channel,
          )}&uid=${encodeURIComponent(joinedUID.toString())}`,
        ),
        fetch(
          `/api/generate-agora-token?channel=${encodeURIComponent(
            session.agoraData.channel,
          )}&uid=${encodeURIComponent(session.agoraData.uid)}`,
        ),
      ]);
      const [rtcData, rtmData] = await Promise.all([
        rtcResponse.json(),
        rtmResponse.json(),
      ]);
      if (rtcResponse.ok && rtmResponse.ok) {
        await client.renewToken(rtcData.token);
        await session.rtmClient.renewToken(rtmData.token);
      }
    } catch (renewError) {
      console.error("Failed to renew Agora token:", renewError);
    }
  });

  const transcript = useMemo(() => {
    return rawTranscript.map((item) => ({
      ...item,
      text: normalizeTranscriptSpacing(item.text),
    }));
  }, [rawTranscript]);

  const messageList = useMemo(() => getMessageList(transcript), [transcript]);
  const currentInProgressMessage = useMemo(
    () => getCurrentInProgressMessage(transcript),
    [transcript],
  );

  const handleMicToggle = useCallback(async () => {
    const next = !isEnabled;
    if (!localMicrophoneTrack) {
      setIsEnabled(next);
      return;
    }

    try {
      await localMicrophoneTrack.setEnabled(next);
      setIsEnabled(next);
    } catch (toggleError) {
      console.error("Failed to toggle microphone:", toggleError);
    }
  }, [isEnabled, localMicrophoneTrack]);

  const latestAssistantMessage = useMemo(() => {
    const latest = [...messageList]
      .reverse()
      .find((item) => item.uid === Number(agentUid));
    return latest?.text ?? currentInProgressMessage?.text ?? "";
  }, [agentUid, currentInProgressMessage?.text, messageList]);

  const connectionLabel = useMemo(() => {
    if (connectionState === "CONNECTING") {
      return "Connecting";
    }
    if (connectionState === "RECONNECTING") {
      return "Reconnecting";
    }
    if (connectionState === "CONNECTED" && isAgentConnected) {
      return "Listening";
    }
    if (connectionState === "CONNECTED") {
      return "Waiting for agent";
    }
    if (connectionState === "DISCONNECTING") {
      return "Disconnecting";
    }
    return "Disconnected";
  }, [connectionState, isAgentConnected]);

  return (
    <section className="agora-rail__session-shell">
      <section className="agora-rail__card agora-rail__card--transcript">
        <div className="agora-rail__section-head">
          <div>
            <p className="agora-rail__section-kicker">Live transcript</p>
            <h3 className="agora-rail__section-title">Voice turns</h3>
          </div>
          <div
            className={`agora-rail__presence ${
              connectionState === "CONNECTED" && isAgentConnected
                ? "agora-rail__presence--live"
                : ""
            }`}
          >
            <span className="agora-rail__presence-dot" aria-hidden="true" />
            <span>{connectionLabel}</span>
          </div>
        </div>

        <p className="agora-rail__section-copy">
          {latestAssistantMessage || "Listening for your voice..."}
        </p>

        <div className="agora-rail__transcript-list">
          {messageList.length === 0 && !currentInProgressMessage ? (
            <div className="agora-rail__empty">
              Ask, “tell me about it,” and the transcript will appear here.
            </div>
          ) : (
            <>
              {messageList.map((message, index) => {
                const isAgent = message.uid === Number(DEFAULT_AGENT_UID);
                const time = formatTime(message.createdAt);

                return (
                  <article
                    key={`${message.turn_id}-${index}`}
                    className={`agora-rail__bubble ${
                      isAgent
                        ? "agora-rail__bubble--agent"
                        : "agora-rail__bubble--user"
                    }`}
                  >
                    <div className="agora-rail__bubble-label">
                      {isAgent ? "Agora" : "You"}
                      {time ? ` · ${time}` : ""}
                    </div>
                    <p>{message.text || "..."}</p>
                  </article>
                );
              })}
              {currentInProgressMessage && (
                <article className="agora-rail__bubble agora-rail__bubble--agent agora-rail__bubble--live">
                  <div className="agora-rail__bubble-label">Agora · live</div>
                  <p>{currentInProgressMessage.text || "..."}</p>
                </article>
              )}
            </>
          )}
        </div>

        <details className="agora-rail__trace-panel">
          <summary className="agora-rail__trace-summary">
            Request log
            <span>{requestTrace.length} event{requestTrace.length === 1 ? "" : "s"}</span>
          </summary>
          {requestTrace.length === 0 ? (
            <p className="agora-rail__trace-empty">
              Waiting for the image request and agent responses to appear here.
            </p>
          ) : (
            <div className="agora-rail__trace-list">
              {requestTrace.slice(-5).map((entry) => (
                <article
                  key={entry.id}
                  className={`agora-rail__trace-item agora-rail__trace-item--${entry.kind}`}
                >
                  <div className="agora-rail__trace-item-head">
                    <strong>{entry.label}</strong>
                    <span>{new Date(entry.timestamp).toLocaleTimeString()}</span>
                  </div>
                  <p className="agora-rail__trace-detail">{entry.detail}</p>
                  {entry.previewBase64 ? (
                    <div className="agora-rail__trace-preview">
                      <img
                        alt="Selected whiteboard image sent to Agora"
                        src={`data:image/png;base64,${entry.previewBase64}`}
                      />
                      <span>Selection image preview</span>
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
          )}
        </details>
      </section>

      <section className="agora-rail__card agora-rail__card--selection">
        <div className="agora-rail__section-head">
          <div>
            <p className="agora-rail__section-kicker">Selection details</p>
            <h3 className="agora-rail__section-title">
              {selectionSummary ? selectionSummary.title : "Nothing selected"}
            </h3>
          </div>
          <span className="agora-rail__status">
            {selectionSummary
              ? `${selectionSummary.count} item${
                  selectionSummary.count === 1 ? "" : "s"
                }`
              : "Waiting"}
          </span>
        </div>

        <p className="agora-rail__section-copy">
          {selectionSummary
            ? selectionSummary.subtitle
            : "Pick one or more elements on the canvas. Agora will explain the selection as a single context."}
        </p>

        {selectionSummary ? (
          <div className="agora-rail__selection">
            {selectionSummary.focus === "math" &&
            selectionSummary.primaryText ? (
              <div className="agora-rail__selection-highlight">
                {selectionSummary.primaryText}
              </div>
            ) : null}
            <div className="agora-rail__selection-list">
              {selectionSummary.items.map((item) => (
                <div key={item.id} className="agora-rail__selection-item">
                  <span className="agora-rail__selection-item-title">
                    {item.description}
                  </span>
                  <span className="agora-rail__selection-item-meta">
                    {item.position} · {item.size}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </section>

      <AgoraRailFooter
        agentMetrics={agentMetrics}
        canEndSession
        isEnabled={isEnabled}
        isLive
        isStarting={false}
        onEndSession={onEndSession}
        onMicClick={handleMicToggle}
        promptNote='Click the mic to mute or unmute. Use “tell me about it” to continue talking.'
      />

      {remoteUsers.map((user) => (
        <div key={user.uid} className="agora-rail__remote-audio" aria-hidden="true">
          <RemoteUser user={user} />
        </div>
      ))}
    </section>
  );
}

function AgoraRailFooter({
  agentMetrics,
  canEndSession,
  isEnabled,
  isLive,
  isStarting,
  onEndSession,
  onMicClick,
  promptNote,
}: {
  agentMetrics: { type: string; name: string; value: number; timestamp: number }[];
  canEndSession: boolean;
  isEnabled: boolean;
  isLive: boolean;
  isStarting: boolean;
  onEndSession: () => void;
  onMicClick: () => void;
  promptNote: string;
}) {
  return (
    <div className="agora-rail__footer">
      {agentMetrics.length > 0 && (
        <div className="agora-rail__metrics">
          {agentMetrics.slice(-3).map((metric) => (
            <span key={`${metric.type}-${metric.name}-${metric.timestamp}`}>
              {metric.name} {Math.round(metric.value)}ms
            </span>
          ))}
        </div>
      )}

      <div className="agora-rail__controls">
        <button
          type="button"
          className="agora-rail__mic-button"
          onClick={onMicClick}
          aria-label={
            isLive
              ? isEnabled
                ? "Mute microphone"
                : "Unmute microphone"
              : "Start Agora mic"
          }
          disabled={isStarting}
        >
          <svg
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            viewBox="0 0 24 24"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M12 18.75a6 6 0 0 0 6-6v-1.5m-6 7.5a6 6 0 0 1-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 0 1-3-3V4.5a3 3 0 1 1 6 0v8.25a3 3 0 0 1-3 3Z"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <button
          type="button"
          className="agora-rail__end-button"
          onClick={onEndSession}
          disabled={!canEndSession}
        >
          End session
        </button>
      </div>

      <div className="agora-rail__prompt-note">{promptNote}</div>
    </div>
  );
}
