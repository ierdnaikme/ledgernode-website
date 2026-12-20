package store

// SetFileCaps lowers the file body caps of one store, so a test need not write 128 MiB.
func (s *Store) SetFileCaps(perBrowser, total int64) {
	s.fileCaps = fileCaps{perBrowser: perBrowser, total: total}
}
