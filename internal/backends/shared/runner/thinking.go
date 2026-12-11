package runner

import "time"

// Kinds of the liveness signals that say what the agent is doing. Core
// forwards the kind to the clients, which show it while a Job runs.
const (
	// ProgressThinking says the agent is reasoning before it acts.
	ProgressThinking = "thinking"
	// ProgressWorking says the agent is at work, and ends a thought.
	ProgressWorking = "agent.working"
)

// ThinkingSignalEvery is the most often a thinking signal goes out. Providers
// report a thought's progress about once a second; clients drop a signal after
// fifteen seconds, so this keeps a long thought on screen without a flood.
const ThinkingSignalEvery = 5 * time.Second

// ThinkingSignal decides when the clients hear that the agent is thinking.
// Its zero value is ready to use. It is not safe for concurrent use: each
// provider stream reader keeps its own.
type ThinkingSignal struct {
	on   bool
	last time.Time
}

// Frame records that the provider reported thinking at now, and says whether a
// thinking signal should go out: the first of a thought at once, then one every
// ThinkingSignalEvery at most.
func (s *ThinkingSignal) Frame(now time.Time) bool {
	if s.on && now.Sub(s.last) < ThinkingSignalEvery {
		return false
	}
	s.on, s.last = true, now
	return true
}

// Acted records that the agent did something visible, which ends the thought
// under way. It says whether there was one, so the clients can be told at once
// rather than when the last signal expires.
func (s *ThinkingSignal) Acted() bool {
	was := s.on
	s.on = false
	return was
}
