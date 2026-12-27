package domain

// Preferences are what a person chose for how Threavia looks to them. They
// follow the person on every client and device. The zero value is the
// default of each.
type Preferences struct {
	// ShowSessionModel shows the model and effort of each Session's next Job
	// in the session lists. Off by default.
	ShowSessionModel bool `json:"showSessionModel"`
}

// PreferencesPatch changes only the preferences it names.
type PreferencesPatch struct {
	ShowSessionModel *bool `json:"showSessionModel,omitempty"`
}

// Apply returns p with the patch's preferences set.
func (p Preferences) Apply(patch PreferencesPatch) Preferences {
	if patch.ShowSessionModel != nil {
		p.ShowSessionModel = *patch.ShowSessionModel
	}
	return p
}
