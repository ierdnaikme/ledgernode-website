package store

// SetFileCaps lowers the file body byte caps of one store, so a test need not write 128 MiB.
func (s *Store) SetFileCaps(perBrowser, total int64) {
	s.fileCaps.perBrowser = perBrowser
	s.fileCaps.total = total
}

// SetFileCountCaps lowers the file body row-count caps of one store for testing.
func (s *Store) SetFileCountCaps(perBrowser, total int) {
	s.fileCaps.maxPerBrowser = perBrowser
	s.fileCaps.maxTotal = total
}
