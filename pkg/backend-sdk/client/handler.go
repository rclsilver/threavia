package client

import (
	"context"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
)

// Handler receives the Core commands addressed to this backend.
//
// Every method is called from the control stream reader goroutine and must
// return quickly: long work belongs in a goroutine owned by the adapter. A
// returned error is reported to Core as a rejected CommandResult, it does not
// tear the connection down.
type Handler interface {
	// OnConnected is called once the Welcome lease has been received.
	OnConnected(ctx context.Context, welcome *backendv1.Welcome) error
	// OnDisconnected is called when the control stream drops, with the cause.
	OnDisconnected(ctx context.Context, cause error)

	// OnStartJob starts or resumes a Job. An empty native session id means a
	// fresh provider session must be created for the Run.
	OnStartJob(ctx context.Context, cmd *backendv1.StartJob) error
	// OnCancelJob asks the backend to stop a Job. The Job reaches CANCELLED only
	// once the backend confirms the stop with a job cancelled event.
	OnCancelJob(ctx context.Context, cmd *backendv1.CancelJob) error
	// OnUpdateJobPolicy replaces the policy of a running Job, after the user
	// changed it. A backend that does not support it keeps the policy the Job
	// started with, and the next Job gets the new one anyway.
	OnUpdateJobPolicy(ctx context.Context, cmd *backendv1.UpdateJobPolicy) error

	// OnValidationResolution delivers the user decision on a pending validation.
	OnValidationResolution(ctx context.Context, cmd *backendv1.ValidationResolution) error
	// OnUserInputResolution delivers the user answer to a pending input request.
	OnUserInputResolution(ctx context.Context, cmd *backendv1.UserInputResolution) error

	// OnJobInputNow interrupts and reorients the running work. Optional CODE
	// feature.
	OnJobInputNow(ctx context.Context, cmd *backendv1.JobInputNow) error
	// OnJobInputNext injects an instruction after the current action. Optional
	// CODE feature.
	OnJobInputNext(ctx context.Context, cmd *backendv1.JobInputNext) error

	// OnReconcileInstruction applies a Core reconciliation decision, typically
	// replaying events or reissuing a cancellation.
	OnReconcileInstruction(ctx context.Context, cmd *backendv1.ReconcileInstruction) error
}

// WorkspaceDiffer is implemented by a Handler that can show what a Job changed
// in a file, from the trees its WorkspaceChanged event reported (spec section
// 22). Optional: a backend without it answers that it cannot.
//
// Called on a goroutine of its own, because computing a diff reads the
// filesystem and must not hold the control stream.
type WorkspaceDiffer interface {
	OnWorkspaceDiffRequest(ctx context.Context, req *backendv1.WorkspaceDiffRequest) *backendv1.WorkspaceDiff
}

type ReviewWorkspaceReader interface {
	OnReviewWorkspaceRequest(context.Context, *backendv1.ReviewWorkspaceRequest) *backendv1.ReviewWorkspace
}

type MonitorManager interface {
	OnMonitorControl(context.Context, *backendv1.MonitorControl)
}

// ScratchManager is implemented by a Handler that deletes the scratch
// directories Core names in a ScratchVerdict. Optional: without it, a verdict
// is ignored and nothing is deleted.
//
// Called on a goroutine of its own: deleting a large tree must not hold the
// control stream. Each verdict gets its own goroutine, so calls may overlap:
// the implementation serialises its deletions.
type ScratchManager interface {
	OnScratchVerdict(context.Context, *backendv1.ScratchVerdict)
}

type MCPManager interface {
	OnMCPRequest(context.Context, *backendv1.McpRequest) *backendv1.McpResponse
}

// RepositoryReader is implemented by a Handler that can tell where a Session's
// working directory stands in git: branch, distance from its upstream, what is
// not committed. Optional: a backend without it answers that it cannot.
//
// Called on a goroutine of its own: reading a repository, and fetching it when
// asked, must not hold the control stream.
type RepositoryReader interface {
	OnRepositoryStatusRequest(ctx context.Context, req *backendv1.RepositoryStatusRequest) *backendv1.RepositoryStatus
}

// WorkspaceFileLister is implemented by a Handler that can name the files of a
// Session's working directory, so that a person can mention one in a message.
// Optional: a backend without it answers that it cannot, and does not announce
// the WORKSPACE_FILES feature.
//
// Called on a goroutine of its own: listing a large tree must not hold the
// control stream.
type WorkspaceFileLister interface {
	OnWorkspaceFilesRequest(ctx context.Context, req *backendv1.WorkspaceFilesRequest) *backendv1.WorkspaceFiles
}

// BaseHandler implements Handler by rejecting every command. Embed it to
// implement only the commands a backend actually supports.
type BaseHandler struct{}

// OnConnected implements Handler.
func (BaseHandler) OnConnected(context.Context, *backendv1.Welcome) error { return nil }

// OnDisconnected implements Handler.
func (BaseHandler) OnDisconnected(context.Context, error) {}

// OnStartJob implements Handler.
func (BaseHandler) OnStartJob(context.Context, *backendv1.StartJob) error {
	return ErrUnsupportedCommand
}

// OnCancelJob implements Handler.
func (BaseHandler) OnCancelJob(context.Context, *backendv1.CancelJob) error {
	return ErrUnsupportedCommand
}

// OnUpdateJobPolicy implements Handler.
func (BaseHandler) OnUpdateJobPolicy(context.Context, *backendv1.UpdateJobPolicy) error {
	return ErrUnsupportedCommand
}

// OnValidationResolution implements Handler.
func (BaseHandler) OnValidationResolution(context.Context, *backendv1.ValidationResolution) error {
	return ErrUnsupportedCommand
}

// OnUserInputResolution implements Handler.
func (BaseHandler) OnUserInputResolution(context.Context, *backendv1.UserInputResolution) error {
	return ErrUnsupportedCommand
}

// OnJobInputNow implements Handler.
func (BaseHandler) OnJobInputNow(context.Context, *backendv1.JobInputNow) error {
	return ErrUnsupportedCommand
}

// OnJobInputNext implements Handler.
func (BaseHandler) OnJobInputNext(context.Context, *backendv1.JobInputNext) error {
	return ErrUnsupportedCommand
}

// OnReconcileInstruction implements Handler.
func (BaseHandler) OnReconcileInstruction(context.Context, *backendv1.ReconcileInstruction) error {
	return ErrUnsupportedCommand
}
