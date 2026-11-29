// The control package's targets for the router's nodes: which numbered jack a MIC/LINE input node's
// side is and which source token a digital input source node is, for the input stage (K35
// "Physical inputs and source gain", `InputTarget`, `SourceTarget`), and which channel number a
// mixer channel node is, for the channel controls (K35 "Channel identity and basic controls",
// `ChannelTarget`). The plan keeps the values on its own nodes (plan.ts), so every read or write of
// these families through the package goes through here.

import type { SourceToken } from "@urx/device-control/catalog";

/** The first jack (numbered from 1) of each MIC/LINE input node; its R side is the next one. */
const FIRST_JACK: Readonly<Record<string, number>> = { "in.micline_1_2": 1, "in.micline_3_4": 3 };

/** The source token of each digital input source node. */
const SOURCE_TOKEN: Readonly<Record<string, SourceToken>> = {
  "in.aux": "aux",
  "in.sdplay": "sd-playback",
  "in.usbdaw_1_2": "usb-daw-1-2",
  "in.usbdaw_3_4": "usb-daw-3-4",
  "in.usbdaw_5_6": "usb-daw-5-6",
  "in.usbdaw_7_8": "usb-daw-7-8",
  "in.usbdaw_9_10": "usb-daw-9-10",
  "in.usbdaw_11_12": "usb-daw-11-12",
  "in.usbmain_a": "usb-main-a",
  "in.usbmain_b": "usb-main-b",
  "in.usbmain_c": "usb-main-c",
  "in.usbsub": "usb-sub",
  "in.hdmi": "hdmi",
};

/** The jack a MIC/LINE input node's side is, or undefined for any other node. */
export function jackOf(nodeId: string, side: "L" | "R"): number | undefined {
  const first = FIRST_JACK[nodeId];
  return first === undefined ? undefined : first + (side === "R" ? 1 : 0);
}

/** The MIC/LINE input node and side of jack `jack`, or undefined for a jack no node holds. */
export function holderOfJack(jack: number): { nodeId: string; side: "L" | "R" } | undefined {
  for (const [nodeId, first] of Object.entries(FIRST_JACK)) {
    if (jack === first) return { nodeId, side: "L" };
    if (jack === first + 1) return { nodeId, side: "R" };
  }
  return undefined;
}

/** Every digital input source node with its source token. */
export function sourceNodes(): readonly (readonly [string, SourceToken])[] {
  return Object.entries(SOURCE_TOKEN);
}

/** The source token of a digital input source node, or undefined for any other node. */
export function sourceTokenOf(nodeId: string): SourceToken | undefined {
  return SOURCE_TOKEN[nodeId];
}

/** The digital input source node of `token`. */
export function sourceNodeOf(token: SourceToken): string {
  const found = Object.entries(SOURCE_TOKEN).find(([, t]) => t === token);
  if (!found) throw new Error(`no source node for ${token}`);
  return found[0];
}

/** The control package's channel number of a mixer channel node: n for mono CH n (`ch<n>`), and a
 *  fixed stereo channel's first number (`ch_<n>_<n+1>`); undefined for any other node. */
export function channelOf(nodeId: string): number | undefined {
  const mono = /^ch(\d+)$/.exec(nodeId);
  if (mono) return Number(mono[1]);
  const stereo = /^ch_(\d+)_\d+$/.exec(nodeId);
  return stereo ? Number(stereo[1]) : undefined;
}

/** `channelOf` for a node the caller holds to be a mixer channel: throws for any other node. */
export function mixerChannelOf(nodeId: string): number {
  const channel = channelOf(nodeId);
  if (channel === undefined) throw new Error(`${nodeId} is no mixer channel`);
  return channel;
}
