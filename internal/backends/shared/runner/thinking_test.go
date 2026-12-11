package runner

import (
	"testing"
	"time"
)

// TestThinkingSignal pins how often clients hear that the agent is thinking.
// Often enough that a long thought never outlives a signal, which clients
// drop after fifteen seconds, but no more than one every five seconds, where
// the provider reports progress about once a second. A thought that follows an
// action is a new one, whose signal goes at once so its counter starts at the
// right moment.
func TestThinkingSignal(t *testing.T) {
	t0 := time.Unix(0, 0)
	var s ThinkingSignal

	if !s.Frame(t0) {
		t.Fatal("the first frame of a thought sends no signal")
	}
	if s.Frame(t0.Add(time.Second)) {
		t.Fatal("a frame one second later sends a signal, want one every five seconds at most")
	}
	if !s.Frame(t0.Add(ThinkingSignalEvery)) {
		t.Fatal("a frame five seconds later sends no signal: a long thought would expire on the clients")
	}
	if !s.Acted() {
		t.Fatal("acting after a thought does not end it")
	}
	if s.Acted() {
		t.Fatal("acting twice ends the same thought twice")
	}
	if !s.Frame(t0.Add(6 * time.Second)) {
		t.Fatal("a thought after an action waits for the five seconds of the previous one")
	}

	var fresh ThinkingSignal
	if fresh.Acted() {
		t.Fatal("acting with no thought under way ends one")
	}
}
