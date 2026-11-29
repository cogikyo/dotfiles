package state

import "strings"

// SetArrival records the class with open notices whose window a switch to ws focuses; leaving ws clears it.
func (s *State) SetArrival(ws int, class string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.arrivalWS, s.arrival = ws, strings.ToLower(class)
}

// GetArrival returns the lowercased class recorded by SetArrival, or "" after its workspace was left.
func (s *State) GetArrival() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.arrival
}
