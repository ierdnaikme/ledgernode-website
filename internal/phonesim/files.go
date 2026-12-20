package phonesim

import (
	"context"
	"fmt"
	"net/http"

	"github.com/ierdnaikme/ledgernode-website/internal/fileblob"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

// This file is the simulator's half of a file dropped on the website (spec/inbox.md part 7): it
// downloads a file.import item's body and runs the phone's six checks. It does not import anything:
// an applied file adds no row to the mirror, and its result carries no transaction ID, exactly as
// the phone records it.

// OpenFile runs the six checks of spec/inbox.md 7.3 on what the server answered for a file.import
// item: body is the answer's bytes, found is false for a 404. proposalText is the item's decrypted
// proposal. It returns the file's bytes, or a *fileblob.Rejection (file_missing or file_invalid).
func OpenFile(body []byte, found bool, proposalText []byte, itemID, installationID string) ([]byte, error) {
	decoded, err := proposal.DecodeProposal(proposalText)
	if err != nil {
		return nil, err
	}
	if decoded.File == nil {
		return nil, fmt.Errorf("phonesim: item %s is not a file.import", itemID)
	}

	return fileblob.Open(body, found, decoded.File.Params(), itemID, installationID)
}

// openFile downloads and checks the body of a file.import item that opened and decoded. A 404 is
// file_missing; any other failure of the request decides nothing and is kept as FileErr, so the
// item cannot be applied until a later fetch works.
func (p *Phone) openFile(ctx context.Context, item *InboxItem) {
	status, data, err := p.request(ctx, http.MethodGet, "/v1/inbox/"+item.ItemID+"/file", nil, nil, true)
	switch {
	case err != nil:
		item.FileErr = err

		return
	case status == http.StatusNotFound:
		item.File, item.FileErr = OpenFile(nil, false, item.Proposal, item.ItemID, p.state.InstallationID)

		return
	case status != http.StatusOK:
		item.FileErr = check(status, data, http.StatusOK)

		return
	}
	item.File, item.FileErr = OpenFile(data, true, item.Proposal, item.ItemID, p.state.InstallationID)
}

// fileReady says whether a file.import item can be applied: its body passed the six checks.
func fileReady(item InboxItem) error {
	if item.Change == nil || item.Change.File == nil || item.File != nil {
		return nil
	}

	return fmt.Errorf("phonesim: the file of item %s cannot be imported: %w", item.ItemID, item.FileErr)
}
