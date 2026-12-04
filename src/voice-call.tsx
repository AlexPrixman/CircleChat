import { useEffect, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import { Mic, MicOff, Phone, PhoneOff, Video, VideoOff } from "lucide-react";
import { api } from "./api";
import type { SoundController } from "./sounds";
import { titleOf, type Conversation, type Person } from "./types";

export type CallMedia = "audio" | "video";
type CallState = {
  conversationId: string;
  callId: string | null;
  initiatorId: string | null;
  media: CallMedia | null;
  participants: string[];
  active: boolean;
  peers?: string[];
};
type Invite = {
  callId: string;
  conversationId: string;
  media: CallMedia;
  from: { id: string; name: string };
};
type Signal = {
  callId: string;
  conversationId: string;
  fromUserId: string;
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
};
type Session = { callId: string; conversationId: string; participants: string[]; media: CallMedia };
type Runtime = Session & {
  local: MediaStream;
  config: RTCConfiguration;
  peers: Map<string, RTCPeerConnection>;
  queued: Map<string, RTCIceCandidateInit[]>;
};
type Remote = { userId: string; stream: MediaStream };
const message = (e: unknown) => {
  if (e instanceof Error && e.name === "NotAllowedError") return "Allow microphone and camera access in your browser to join this call.";
  if (e instanceof Error && e.name === "NotFoundError") return "The required microphone or camera could not be found.";
  return e instanceof Error ? e.message : "Unable to connect the call";
};

export function useVoiceCalls(socket: Socket | null, selected: string, me: string, sounds: SoundController, onError: (message: string) => void) {
  const [incoming, setIncoming] = useState<Invite | null>(null);
  const [available, setAvailable] = useState<CallState | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [remote, setRemote] = useState<Remote[]>([]);
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  const [status, setStatus] = useState("");
  const [outgoingRinging, setOutgoingRinging] = useState(false);
  const runtime = useRef<Runtime | null>(null);
  const outgoingRingId = useRef<string | null>(null);
  const latestStates = useRef(new Map<string, CallState>());
  const entering = useRef(false);
  const pendingStream = useRef<MediaStream | null>(null);
  const generation = useRef(0);
  const mounted = useRef(true);
  const bufferedSignals = useRef<Signal[]>([]);
  const currentSocket = useRef(socket);
  const selectedRef = useRef(selected);
  currentSocket.current = socket;
  selectedRef.current = selected;

  function finish(notify = true) {
    const call = runtime.current;
    if (!call) return;
    runtime.current = null;
    outgoingRingId.current = null;
    setOutgoingRinging(false);
    if (notify && currentSocket.current?.connected)
      currentSocket.current.emit("call:leave", { callId: call.callId });
    for (const pc of call.peers.values()) pc.close();
    call.local.getTracks().forEach((track) => track.stop());
    setSession(null);
    setRemote([]);
    setMuted(false);
    setCameraOff(false);
    setStatus("");
  }
  function signal(call: Runtime, toUserId: string, data: { description?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit }) {
    currentSocket.current?.emit("call:signal", {
      callId: call.callId, conversationId: call.conversationId, toUserId, ...data,
    }, (response: { ok: boolean; error?: string }) => {
      if (!response?.ok && runtime.current === call)
        setStatus(response?.error || "Call signal could not be delivered");
    });
  }
  function peer(call: Runtime, userId: string) {
    const existing = call.peers.get(userId);
    if (existing) return existing;
    const pc = new RTCPeerConnection(call.config);
    call.peers.set(userId, pc);
    call.local.getTracks().forEach((track) => pc.addTrack(track, call.local));
    pc.onicecandidate = (event) => {
      if (event.candidate && runtime.current === call)
        signal(call, userId, { candidate: event.candidate.toJSON() });
    };
    pc.ontrack = (event) => {
      if (runtime.current !== call) return;
      const stream = event.streams[0] || new MediaStream([event.track]);
      setRemote((old) => [...old.filter((r) => r.userId !== userId), { userId, stream }]);
    };
    pc.onconnectionstatechange = () => {
      if (runtime.current !== call) return;
      if (pc.connectionState === "connected") {
        outgoingRingId.current = null;
        setOutgoingRinging(false);
        setStatus("Connected");
      }
      else if (pc.connectionState === "failed") setStatus("A connection failed. Leave and rejoin to try again.");
      else if (pc.connectionState === "disconnected") setStatus("Connection interrupted. Reconnecting…");
    };
    return pc;
  }
  async function offer(call: Runtime, userId: string) {
    const pc = peer(call, userId);
    await pc.setLocalDescription(await pc.createOffer());
    if (runtime.current === call && pc.localDescription)
      signal(call, userId, { description: pc.localDescription.toJSON() });
  }
  async function receive(data: Signal) {
    const call = runtime.current;
    if (!call || call.callId !== data.callId || call.conversationId !== data.conversationId) return;
    const pc = peer(call, data.fromUserId);
    if (data.description) {
      await pc.setRemoteDescription(data.description);
      for (const candidate of call.queued.get(data.fromUserId) || [])
        await pc.addIceCandidate(candidate);
      call.queued.delete(data.fromUserId);
      if (data.description.type === "offer") {
        await pc.setLocalDescription(await pc.createAnswer());
        if (runtime.current === call && pc.localDescription)
          signal(call, data.fromUserId, { description: pc.localDescription.toJSON() });
      }
    } else if (data.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
      else call.queued.set(data.fromUserId, [...(call.queued.get(data.fromUserId) || []), data.candidate]);
    }
  }
  async function enter(conversationId: string, callId?: string, media: CallMedia = "audio") {
    const connection = currentSocket.current;
    if (!connection?.connected || runtime.current || entering.current) {
      onError("Finish your current call or reconnect first");
      return;
    }
    let stream: MediaStream | null = null;
    let joined: string | null = null;
    entering.current = true;
    const attempt = ++generation.current;
    const isCurrent = () => mounted.current && generation.current === attempt && currentSocket.current === connection && connection.connected;
    sounds.stopRinging();
    setIncoming(null);
    setStatus("Connecting…");
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined")
        throw new Error("Calls need a browser with microphone and WebRTC support");
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: media === "video" ? { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } } : false,
      });
      if (!isCurrent()) throw new Error("Call cancelled");
      pendingStream.current = stream;
      const config = await api<{ iceServers: RTCIceServer[] }>("/call-config");
      if (!isCurrent()) throw new Error("Call cancelled");
      const response: { ok: boolean; error?: string; value?: CallState } = await connection.timeout(10000).emitWithAck(
        callId ? "call:join" : "call:start",
        { conversationId, ...(callId ? { callId } : { media }) },
      );
      if (!response?.ok || !response.value?.callId)
        throw new Error(response?.error || "Call unavailable. Please retry");
      joined = response.value.callId;
      if (!isCurrent()) throw new Error("Call cancelled");
      if ((response.value.media || "audio") !== media) throw new Error("Call type changed. Please try again.");
      const latest = latestStates.current.get(conversationId);
      const participants = latest?.active && latest.callId === joined ? latest.participants : response.value.participants;
      const call: Runtime = {
        callId: joined, conversationId, participants, media: response.value.media || "audio",
        local: stream, config: { iceServers: config.iceServers },
        peers: new Map(), queued: new Map(),
      };
      pendingStream.current = null;
      runtime.current = call;
      outgoingRingId.current = !callId && participants.length === 1 ? joined : null;
      setOutgoingRinging(outgoingRingId.current === joined);
      for (const event of bufferedSignals.current.filter((event) => event.callId === joined))
        await receive(event);
      bufferedSignals.current = [];
      setSession({ callId: joined, conversationId, participants: call.participants, media: call.media });
      setIncoming(null);
      setStatus(callId ? "Joining call…" : "Ringing your people…");
      for (const userId of response.value.peers || []) await offer(call, userId);
    } catch (e) {
      if (joined) connection.emit("call:leave", { callId: joined });
      if (runtime.current?.callId === joined) finish(false);
      else stream?.getTracks().forEach((track) => track.stop());
      if (isCurrent()) { setStatus(""); onError(message(e)); }
    } finally {
      if (pendingStream.current === stream) pendingStream.current = null;
      if (generation.current === attempt) entering.current = false;
    }
  }
  async function decline() {
    const invite = incoming;
    sounds.stopRinging();
    setIncoming(null);
    if (invite && currentSocket.current?.connected)
      currentSocket.current.emit("call:decline", { conversationId: invite.conversationId, callId: invite.callId });
  }
  function toggleMute() {
    const call = runtime.current;
    if (!call) return;
    const next = !muted;
    call.local.getAudioTracks().forEach((track) => { track.enabled = !next; });
    setMuted(next);
  }
  function toggleCamera() {
    const call = runtime.current;
    if (!call || call.media !== "video") return;
    const next = !cameraOff;
    call.local.getVideoTracks().forEach((track) => { track.enabled = !next; });
    setCameraOff(next);
  }

  useEffect(() => {
    if ((incoming && !session) || (session && outgoingRinging)) sounds.startRinging();
    else sounds.stopRinging();
    return () => sounds.stopRinging();
  }, [incoming?.callId, session?.callId, outgoingRinging, sounds]);

  useEffect(() => {
    if (!socket) return;
    const onInvite = (invite: Invite) => {
      if (!runtime.current && !entering.current) setIncoming({ ...invite, media: invite.media || "audio" });
    };
    const onChanged = (state: CallState) => {
      if (state.active) latestStates.current.set(state.conversationId, state);
      else latestStates.current.delete(state.conversationId);
      if (state.conversationId === selectedRef.current) setAvailable(state);
      if (runtime.current?.callId === state.callId) {
        if (state.participants.length > 1 && outgoingRingId.current === state.callId) {
          outgoingRingId.current = null;
          setOutgoingRinging(false);
        }
        setSession({ callId: state.callId!, conversationId: state.conversationId, participants: state.participants, media: state.media || "audio" });
        setStatus(state.participants.length > 1
          ? [...runtime.current.peers.values()].some((pc) => pc.connectionState === "connected") ? "Connected" : "Connecting…"
          : "Waiting for someone to join…");
      }
      if (!state.active || state.participants.includes(me))
        setIncoming((old) => old?.conversationId === state.conversationId ? null : old);
    };
    const onEnded = (event: { callId: string; reason: string }) => {
      if (runtime.current?.callId === event.callId) {
        finish(false);
        setStatus(event.reason);
      }
      setIncoming((old) => old?.callId === event.callId ? null : old);
    };
    const onLeft = (event: { callId: string; userId: string }) => {
      const call = runtime.current;
      if (call?.callId !== event.callId) return;
      call.peers.get(event.userId)?.close();
      call.peers.delete(event.userId);
      call.queued.delete(event.userId);
      setRemote((old) => old.filter((r) => r.userId !== event.userId));
    };
    const onDismissed = (event: { callId: string }) =>
      setIncoming((old) => old?.callId === event.callId ? null : old);
    const onSignal = (event: Signal) => {
      if (!runtime.current) {
        bufferedSignals.current = [...bufferedSignals.current.slice(-39), event];
        return;
      }
      void receive(event).catch((e) => onError(message(e)));
    };
    const onDisconnect = () => {
      generation.current++;
      entering.current = false;
      pendingStream.current?.getTracks().forEach((track) => track.stop());
      pendingStream.current = null;
      latestStates.current.clear();
      bufferedSignals.current = []; finish(false); setIncoming(null); setAvailable(null);
    };
    socket.on("call:invite", onInvite);
    socket.on("call:changed", onChanged);
    socket.on("call:ended", onEnded);
    socket.on("call:dismissed", onDismissed);
    socket.on("call:participant-left", onLeft);
    socket.on("call:signal", onSignal);
    socket.on("disconnect", onDisconnect);
    return () => {
      socket.off("call:invite", onInvite);
      socket.off("call:changed", onChanged);
      socket.off("call:ended", onEnded);
      socket.off("call:dismissed", onDismissed);
      socket.off("call:participant-left", onLeft);
      socket.off("call:signal", onSignal);
      socket.off("disconnect", onDisconnect);
    };
  }, [socket, me]);
  useEffect(() => {
    if (!selected) { setAvailable(null); return; }
    let current = true;
    void api<CallState>(`/conversations/${selected}/call`)
      .then((state) => { if (current) setAvailable(state); })
      .catch(() => { if (current) setAvailable(null); });
    return () => { current = false; };
  }, [selected, socket]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
      pendingStream.current?.getTracks().forEach((track) => track.stop());
      pendingStream.current = null;
      finish(true);
    };
  }, []);
  return { incoming, available, session, remote, muted, cameraOff, status, local: runtime.current?.local || null,
    start: (id: string, media: CallMedia = "audio") => enter(id, undefined, media),
    join: (id: string, callId: string, media: CallMedia = "audio") => enter(id, callId, media),
    decline, leave: () => finish(true), toggleMute, toggleCamera };
}

export function CallDock({ calls, conversations, me }: {
  calls: ReturnType<typeof useVoiceCalls>;
  conversations: Conversation[];
  me: Person;
}) {
  const nameOf = (conversationId: string, userId?: string) => {
    const chat = conversations.find((c) => c.id === conversationId);
    if (!userId) return chat ? titleOf(chat, me.id) : "Voice call";
    if (userId === me.id) return "You";
    return chat?.members.find((member) => member.id === userId)?.name || "A participant";
  };
  if (!calls.incoming && !calls.session) return null;
  const media = calls.incoming?.media || calls.session?.media || "audio";
  const label = media === "video" ? "Video" : "Voice";
  return (
    <section className="call-dock" aria-label={`${label} call`} aria-live="polite">
      {calls.incoming && !calls.session && (
        <>
          <div className="call-dock-heading">{media === "video" ? <Video size={20} /> : <Phone size={20} />}<strong>Incoming {label.toLowerCase()} call</strong></div>
          <p>{calls.incoming.from.name} is calling in {nameOf(calls.incoming.conversationId)}.</p>
          <div className="call-actions">
            <button className="call-accept" onClick={() => void calls.join(calls.incoming!.conversationId, calls.incoming!.callId, calls.incoming!.media)}><Phone size={17} /> Join call</button>
            <button onClick={() => void calls.decline()}><PhoneOff size={17} /> Decline</button>
          </div>
        </>
      )}
      {calls.session && (
        <>
          <div className="call-dock-heading">{media === "video" ? <Video size={20} /> : <Phone size={20} />}<strong>{label} call</strong><span>{calls.session.participants.length} in call</span></div>
          <p>{nameOf(calls.session.conversationId)} · {calls.status || "Connected"}</p>
          <div className="call-people">{calls.session.participants.map((id) => <span key={id}>{nameOf(calls.session!.conversationId, id)}</span>)}</div>
          <div className={media === "video" ? "call-video-grid" : undefined}>{calls.remote.map(({ userId, stream }) => (
            <div className={media === "video" ? "call-video" : "remote-audio"} key={userId}>
              <small>{nameOf(calls.session!.conversationId, userId)} {media === "video" ? "video" : "audio"}</small>
              {media === "video" ? <video controls autoPlay playsInline aria-label={`${nameOf(calls.session!.conversationId, userId)} video`}
                ref={(element) => { if (element && element.srcObject !== stream) element.srcObject = stream; }} /> :
                <audio controls autoPlay playsInline aria-label={`${nameOf(calls.session!.conversationId, userId)} audio`}
                  ref={(element) => { if (element && element.srcObject !== stream) element.srcObject = stream; }} />}
            </div>
          ))}</div>
          {media === "video" && calls.local && <div className="call-video call-self-video">
            <video muted autoPlay playsInline aria-label="Your camera preview"
              ref={(element) => { if (element && element.srcObject !== calls.local) element.srcObject = calls.local; }} />
            <small>Your camera {calls.cameraOff ? "(off)" : ""}</small>
          </div>}
          <div className="call-actions">
            <button onClick={calls.toggleMute}>{calls.muted ? <MicOff size={17} /> : <Mic size={17} />}{calls.muted ? "Unmute" : "Mute"}</button>
            {media === "video" && <button onClick={calls.toggleCamera}>{calls.cameraOff ? <VideoOff size={17} /> : <Video size={17} />}{calls.cameraOff ? "Turn camera on" : "Turn camera off"}</button>}
            <button className="call-hangup" onClick={calls.leave}><PhoneOff size={17} /> Leave call</button>
          </div>
        </>
      )}
    </section>
  );
}
