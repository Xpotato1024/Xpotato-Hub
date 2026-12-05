import { decide, initialState, MAX_TIME, reduceEvent } from "./domain.mjs";
import { schedule } from "./fixtures.mjs";

const MOCK_CHANNELS = ["mockRuns.", "mockWork.", "mockReview.", "mockCI.", "mockPolicy."];

/** Create an isolated session over the deterministic synthetic event log. */
export function createSession() {
  const events = [];
  let state = initialState();
  let cursor = 0;
  let scheduleIndex = 0;

  const atTip = () => cursor === events.length;

  function result(ok, event, code) {
    const value = { ok, state: structuredClone(state) };
    if (event !== undefined) value.event = structuredClone(event);
    if (code !== undefined) value.code = code;
    return value;
  }

  function driverError(code) {
    return result(false, undefined, code);
  }

  function append(input) {
    const event = decide(state, input);
    state = reduceEvent(state, event);
    events.push(event);
    cursor += 1;
    return event;
  }

  function apply(input) {
    const event = append(input);
    const code = event.type === "sim.denied" ? event.data.code : undefined;
    return result(code === undefined, event, code);
  }

  function dispatch(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.type !== "string") {
      return driverError("INVALID_COMMAND");
    }
    if (!input.type.startsWith("hub.")) return driverError("WRONG_CHANNEL");
    if (!atTip()) return driverError("READ_ONLY");
    return apply(input);
  }

  function mock(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.type !== "string") {
      return driverError("INVALID_COMMAND");
    }
    if (!MOCK_CHANNELS.some(prefix => input.type.startsWith(prefix))) return driverError("WRONG_CHANNEL");
    if (!atTip()) return driverError("READ_ONLY");
    return apply(input);
  }

  function deliver(feedbackId, outcome) {
    if (typeof feedbackId !== "string" || feedbackId.length === 0) return driverError("INVALID_FEEDBACK_ID");
    if (outcome !== "ack" && outcome !== "silent") return driverError("INVALID_OUTCOME");
    if (!atTip()) return driverError("READ_ONLY");
    if (outcome === "silent") {
      if (!state.feedback.some(feedback => feedback.id === feedbackId)) return driverError("FEEDBACK_UNKNOWN");
      return result(true);
    }
    return apply({ type: "mockTransport.ack", feedbackId });
  }

  function advanceTo(to) {
    if (!Number.isSafeInteger(to) || to < 0 || to > MAX_TIME) return driverError("INVALID_TIME");
    if (!atTip()) return driverError("READ_ONLY");
    if (to < state.now) return driverError("CLOCK_BACKWARD");

    let event;
    while (scheduleIndex < schedule.length && schedule[scheduleIndex].at <= to) {
      const fixture = schedule[scheduleIndex];
      if (fixture.at > state.now) event = append({ type: "clock.advance", to: fixture.at });
      event = append(fixture.input);
      scheduleIndex += 1;
    }
    if (to > state.now) event = append({ type: "clock.advance", to });
    return result(true, event);
  }

  function seek(nextCursor) {
    if (!Number.isSafeInteger(nextCursor) || nextCursor < 0 || nextCursor > events.length) {
      return driverError("INVALID_CURSOR");
    }
    state = events.slice(0, nextCursor).reduce(reduceEvent, initialState());
    cursor = nextCursor;
    return result(true);
  }

  function reset() {
    events.length = 0;
    state = initialState();
    cursor = 0;
    scheduleIndex = 0;
    return result(true);
  }

  function frame() {
    return {
      state: structuredClone(state),
      events: events.slice(0, cursor).map(event => structuredClone(event)),
      cursor,
      length: events.length,
    };
  }

  return { dispatch, mock, deliver, advanceTo, seek, reset, frame };
}
