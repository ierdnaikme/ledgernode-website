package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"

	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

// fallbackHost is used when serve never recorded a host (the database was made some other way).
const fallbackHost = "localhost:8080"

// runReset implements `lnweb reset` (P8). It works while serve holds the database: both use WAL
// and a busy timeout.
func runReset(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("reset", flag.ContinueOnError)
	flags.SetOutput(stderr)
	dataDir := flags.String("data-dir", "", "directory that holds lnweb.db (required)")
	yes := flags.Bool("yes", false, "confirm the reset")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("reset accepts no positional arguments")
	}
	if err := checkDataDir(*dataDir); err != nil {
		return err
	}
	database, err := store.OpenExisting(ctx, *dataDir, nil)
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()
	if !*yes {
		contents, err := database.Contents(ctx)
		if err != nil {
			return err
		}
		snapshot := "no snapshot"
		if contents.Snapshot {
			snapshot = "the stored snapshots"
		}
		return fmt.Errorf("refusing to reset without --yes. It would delete %d device(s) (the phone and every browser), %s, "+
			"%d waiting inbox item(s) and %d file(s), and make the installation unclaimed (it is %s now) with a new setup token",
			contents.Devices, snapshot, contents.Items, contents.Files, contents.State)
	}
	installation, err := database.Installation(ctx)
	if err != nil {
		return err
	}
	deleted, token, err := database.Reset(ctx)
	if err != nil {
		return err
	}
	host := installation.PublicHost
	if host == "" {
		host = fallbackHost
	}
	_, _ = fmt.Fprintf(stdout, "reset: deleted %d device(s), %s, %d inbox item(s) and %d file(s)\n", deleted.Devices,
		map[bool]string{true: "the snapshots", false: "no snapshot"}[deleted.Snapshot], deleted.Items, deleted.Files)
	_, _ = fmt.Fprintf(stdout, "setup address: %s\n", setupAddress(host, token))

	return nil
}
