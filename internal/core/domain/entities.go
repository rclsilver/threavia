package domain

import (
	"time"

	"github.com/rclsilver/threavia/pkg/backend-sdk/quotas"
)

// Project is a logical body of work. It belongs to one user in V1 and groups
// Sessions (spec section 3.1).
type Project struct {
	ID          ProjectID `json:"id"`
	OwnerID     UserID    `json:"ownerId"`
	Name        string    `json:"name"`
	Description string    `json:"description,omitempty"`
	// Instructions are the provider-independent project rules of specification
	// section 18. The backend maps them to whatever its provider reads.
	Instructions string        `json:"instructions,omitempty"`
	Status       ProjectStatus `json:"status"`
	CreatedAt    time.Time     `json:"createdAt"`
	UpdatedAt    time.Time     `json:"updatedAt"`
	ArchivedAt   *time.Time    `json:"archivedAt,omitempty"`
	// UnreadSessions counts its active Sessions with something unread. Filled
	// on lists only, so a client can point at a Project it is not showing.
	UnreadSessions int `json:"unreadSessions,omitempty"`
}

// Session is the long-lived user-visible work context. It is provider and
// backend independent and never holds a provider native session id
// (spec section 3.2).
type Session struct {
	ID        SessionID `json:"id"`
	ProjectID ProjectID `json:"projectId"`
	// ManagerSessionID keeps delegated work attached to its manager across runs.
	ManagerSessionID *SessionID `json:"managerSessionId,omitempty"`
	// Title is generated automatically, user-renamable and has no technical
	// meaning.
	Model  string        `json:"model,omitempty"`
	Effort string        `json:"effort,omitempty"`
	Title  string        `json:"title"`
	Status SessionStatus `json:"status"`
	// WorkingDirectoryID is the optional logical working directory, preferably a
	// KnownDirectory. It is the initial/main cwd only, never a filesystem
	// boundary (spec sections 3.2 and 11).
	WorkingDirectoryID *string    `json:"workingDirectoryId,omitempty"`
	CreatedAt          time.Time  `json:"createdAt"`
	UpdatedAt          time.Time  `json:"updatedAt"`
	ArchivedAt         *time.Time `json:"archivedAt,omitempty"`
	// PinnedAt is when the person pinned the Session, to reach it from any
	// Project. Absent when it is not pinned.
	PinnedAt *time.Time `json:"pinnedAt,omitempty"`
	// ReadSequence is the global sequence of the last event a client showed
	// the person. What the agent said past it has not been read.
	ReadSequence Sequence `json:"readSequence"`
	// SnoozedUntil is when a snoozed Session comes back, and SnoozeUntilChange
	// that it comes back when the agent says something new. Both stay set after
	// it came back, until the person opens it.
	SnoozedUntil      *time.Time `json:"snoozedUntil,omitempty"`
	SnoozeUntilChange bool       `json:"snoozeUntilChange,omitempty"`
	// Snoozed says the Session is out of the way right now.
	Snoozed bool `json:"snoozed,omitempty"`
	// BackendInstanceID is the backend of its latest Run, which its next Job
	// uses; absent before the first message.
	BackendInstanceID *BackendInstanceID `json:"backendInstanceId,omitempty"`
	// ActiveJobStatus is the status of the oldest Job not yet finished, absent
	// when nothing is running or queued. Filled on lists only, so a sidebar can
	// say which Session is working without opening each one.
	ActiveJobStatus *JobStatus `json:"activeJobStatus,omitempty"`
	// Unread says an agent message or a failed Job came after ReadSequence.
	// Filled on lists only, like ActiveJobStatus.
	Unread bool `json:"unread,omitempty"`
}

// Run binds a Session to one BackendInstance and one provider native session.
// Backend choice lives on the Run, not on the Session, and changing backend is
// explicit and creates a new Run (spec section 3.4).
type Run struct {
	ID                RunID             `json:"id"`
	SessionID         SessionID         `json:"sessionId"`
	BackendInstanceID BackendInstanceID `json:"backendInstanceId"`
	// NativeSessionID is nil until the backend reports it.
	NativeSessionID *string      `json:"nativeSessionId,omitempty"`
	ResumeStatus    ResumeStatus `json:"resumeStatus"`
	ResumeReason    *string      `json:"resumeReason,omitempty"`
	CreatedAt       time.Time    `json:"createdAt"`
	UpdatedAt       time.Time    `json:"updatedAt"`
}

// Job is a complete unit of agent work, from user input until completion,
// error, cancellation or a waiting interaction (spec section 3.5).
type Job struct {
	Model  string    `json:"model,omitempty"`
	Effort string    `json:"effort,omitempty"`
	ID     JobID     `json:"id"`
	RunID  RunID     `json:"runId"`
	Status JobStatus `json:"status"`
	// IdempotencyKey carries the client request id used to make enqueueing
	// retry-safe (spec section 27).
	IdempotencyKey *string `json:"-"`
	// OriginChannel is the kind of client that started this work. Core records
	// it so a device that is already watching the work is not also made to ring
	// (spec section 6).
	OriginChannel Channel      `json:"originChannel,omitempty"`
	Error         *string      `json:"error,omitempty"`
	BackendWait   *BackendWait `json:"backendWait,omitempty"`
	CreatedAt     time.Time    `json:"createdAt"`
	UpdatedAt     time.Time    `json:"updatedAt"`
	StartedAt     *time.Time   `json:"startedAt,omitempty"`
	EndedAt       *time.Time   `json:"endedAt,omitempty"`
	// Quiet marks a run of a quiet Schedule, which its agent may dismiss.
	// Dismissed says it did: there was nothing to report, so the end of the
	// Job notifies nobody.
	Quiet     bool `json:"-"`
	Dismissed bool `json:"-"`
	// CallbackSessionID is the session whose agent sent the message that made
	// this Job. It is told of the Job's questions, permissions and end, and
	// may answer them (docs/session-management.md).
	CallbackSessionID *SessionID `json:"callbackSessionId,omitempty"`
	// SenderSessionID is the session whose agent sent that message, with or
	// without a callback. Its reply to that session calls nobody back.
	SenderSessionID *SessionID `json:"-"`
}

// BackendWait describes a stopped provider attempt that Core can retry.
type BackendWait struct {
	Reason  string     `json:"reason"`
	Message string     `json:"message"`
	RetryAt *time.Time `json:"retryAt,omitempty"`
}

// BackendInstance is an autonomous remote execution participant. It belongs to a
// User, not to a Project, and owns provider credentials, native sessions, the
// filesystem and local tools (spec sections 7 and 8).
type BackendInstance struct {
	ID BackendInstanceID `json:"id"`
	// OwnerID is nil while the instance is UNCLAIMED.
	OwnerID   *UserID `json:"ownerId,omitempty"`
	Name      string  `json:"name"`
	IsDefault bool    `json:"isDefault,omitempty"`
	Backend   string  `json:"backend,omitempty"`
	// Version is what the backend reported on its last connection: X.Y.Z
	// for a release build, a short commit for a build from source.
	Version string `json:"version,omitempty"`
	// ProviderVersion is the version of the CLI it drives (claude, codex),
	// X.Y.Z as that CLI reports it; empty when unknown.
	ProviderVersion   string                   `json:"providerVersion,omitempty"`
	Quotas            *quotas.Status           `json:"quotas,omitempty"`
	OwnershipStatus   BackendOwnershipStatus   `json:"ownershipStatus"`
	OperationalStatus BackendOperationalStatus `json:"operationalStatus"`
	ProviderAuthState ProviderAuthState        `json:"providerAuthState"`
	Capabilities      []Capability             `json:"capabilities"`
	// Features are the optional CODE features the backend announced on its
	// last connection.
	Features     []Feature     `json:"features"`
	ModelCatalog *ModelCatalog `json:"modelCatalog,omitempty"`
	Capacity     Capacity      `json:"capacity"`
	// Conditions explain the operational status: why a backend is DEGRADED, in
	// the vocabulary the backend chose (spec section 7).
	Conditions      []Condition `json:"conditions,omitempty"`
	ProtocolVersion int         `json:"protocolVersion"`
	// ConnectionID is the lease of the currently active control stream
	// (spec section 9). It is nil when no connection is active.
	ConnectionID    *string    `json:"-"`
	LastHeartbeatAt *time.Time `json:"lastHeartbeatAt,omitempty"`
	CreatedAt       time.Time  `json:"createdAt"`
	UpdatedAt       time.Time  `json:"updatedAt"`
	RevokedAt       *time.Time `json:"revokedAt,omitempty"`
}

// HasCapability reports whether the instance advertises c.
func (b BackendInstance) HasCapability(c Capability) bool {
	for _, have := range b.Capabilities {
		if have == c {
			return true
		}
	}
	return false
}
