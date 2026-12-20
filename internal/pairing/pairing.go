// Package pairing holds the in-memory pairing sessions (spec/web-pair.md, section 2). A pending
// browser exists only here: its device ID and token hash live in its session, and its devices row
// is inserted when the phone completes the pairing. A restart loses every session, by design.
package pairing

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

// The limits and windows of the spec.
const (
	MaxWaiting = 8
	// MaxWaitingPerSource caps how many waiting sessions one rate-limit key may hold at once (F-05),
	// so one device cannot exhaust all MaxWaiting slots.
	MaxWaitingPerSource = 2
	Lifetime            = 10 * time.Minute
	// ReadableAfterEnd is how long a completed or cancelled session stays readable.
	ReadableAfterEnd = 120 * time.Second
	// retention keeps a session that is no longer readable a little longer, so that its token still
	// authenticates and its owner's status poll gets 404 pairing_expired and not 401.
	retention = 2 * time.Minute
	// maxSessions bounds memory: past it, the oldest sessions that are not waiting go first.
	maxSessions = 256
)

// Errors of the session operations.
var (
	ErrExpired         = errors.New("pairing: no such session, or it expired")
	ErrState           = errors.New("pairing: the session is not waiting")
	ErrPhoneMismatch   = errors.New("pairing: the phone payload is not the registered phone")
	ErrTooManyDevices  = errors.New("pairing: too many browsers")
	ErrTooManySessions = errors.New("pairing: too many waiting sessions")
)

type session struct {
	id             string
	deviceID       string
	label          string
	recipientKey   string
	signingKey     string
	installationID string
	sourceKey      string
	tokenHash      [sha256.Size]byte
	state          string
	expiresAt      time.Time // readable until; for a waiting session also the 10-minute expiry
	purgeAt        time.Time
	mac            string
	phone          webpair.PhonePayload
	created        time.Time
}

// Manager holds the sessions. All methods are safe for concurrent use.
type Manager struct {
	mutex    sync.Mutex
	now      func() time.Time
	sessions map[string]*session
	byToken  map[[sha256.Size]byte]string
}

// New returns an empty manager. A nil now means time.Now.
func New(now func() time.Time) *Manager {
	if now == nil {
		now = time.Now
	}

	return &Manager{now: now, sessions: map[string]*session{}, byToken: map[[sha256.Size]byte]string{}}
}

// StartInput is a validated pair-start request plus the installation it starts on.
type StartInput struct {
	Request        webpair.PairStartRequest
	InstallationID string
	// ActiveBrowsers is the store's count of active browsers.
	ActiveBrowsers int
	// SourceKey is the request's rate-limit key; when non-empty, waiting sessions from the same
	// source are capped at MaxWaitingPerSource.
	SourceKey string
}

// Started is the answer of a pair start.
type Started struct {
	BrowserDeviceID string
	ExpiresAtMS     int64
	PairingID       string
	Token           string
}

// View is a copy of a readable session.
type View struct {
	ID              string
	BrowserDeviceID string
	State           string
	ConfirmationMAC string
	Phone           webpair.PhonePayload
}

// sweep drops sessions past their retention. The caller holds the mutex.
func (m *Manager) sweep(now time.Time) {
	for id, s := range m.sessions {
		if !now.Before(s.purgeAt) {
			m.remove(id, s)
		}
	}
}

func (m *Manager) remove(id string, s *session) {
	delete(m.sessions, id)
	delete(m.byToken, s.tokenHash)
}

func (s *session) waiting(now time.Time) bool {
	return s.state == webpair.StateWaiting && now.Before(s.expiresAt)
}

func (s *session) readable(now time.Time) bool { return now.Before(s.expiresAt) }

func (m *Manager) waitingCounts(now time.Time, sourceKey string) (total, bySource int) {
	for _, s := range m.sessions {
		if s.waiting(now) {
			total++
			if sourceKey != "" && s.sourceKey == sourceKey {
				bySource++
			}
		}
	}

	return total, bySource
}

// Start opens a waiting session. The caller has checked that the installation is claimed. It
// returns ErrTooManyDevices when active browsers plus waiting sessions reach store.MaxBrowsers,
// and otherwise ErrTooManySessions when MaxWaiting sessions are waiting overall or
// MaxWaitingPerSource are waiting for the same SourceKey.
func (m *Manager) Start(input StartInput) (Started, error) {
	idRaw, tokenRaw := make([]byte, 32), make([]byte, 32)
	if _, err := rand.Read(idRaw); err != nil {
		return Started{}, fmt.Errorf("random pairing id: %w", err)
	}
	if _, err := rand.Read(tokenRaw); err != nil {
		return Started{}, fmt.Errorf("random token: %w", err)
	}
	deviceID, err := specenc.NewUUID()
	if err != nil {
		return Started{}, fmt.Errorf("random device id: %w", err)
	}
	m.mutex.Lock()
	defer m.mutex.Unlock()
	now := m.now()
	m.sweep(now)
	waiting, sourceWaiting := m.waitingCounts(now, input.SourceKey)
	switch {
	case input.ActiveBrowsers+waiting >= store.MaxBrowsers:
		return Started{}, ErrTooManyDevices
	case waiting >= MaxWaiting, input.SourceKey != "" && sourceWaiting >= MaxWaitingPerSource:
		return Started{}, ErrTooManySessions
	}
	m.makeRoom()
	started := Started{
		BrowserDeviceID: deviceID,
		ExpiresAtMS:     now.Add(Lifetime).UnixMilli(),
		PairingID:       specenc.EncodeB64(idRaw),
		Token:           specenc.EncodeB64(tokenRaw),
	}
	s := &session{
		id: started.PairingID, deviceID: deviceID, label: input.Request.BrowserLabel,
		recipientKey: input.Request.BrowserRecipientPublicKey, signingKey: input.Request.BrowserSigningPublicKey,
		installationID: input.InstallationID, sourceKey: input.SourceKey, tokenHash: sha256.Sum256(tokenRaw),
		state: webpair.StateWaiting, expiresAt: now.Add(Lifetime), purgeAt: now.Add(Lifetime + retention), created: now,
	}
	m.sessions[s.id] = s
	m.byToken[s.tokenHash] = s.id

	return started, nil
}

// makeRoom keeps the map under maxSessions by dropping the oldest sessions that are not waiting.
// The caller holds the mutex. Waiting sessions are at most MaxWaiting, so this always succeeds.
func (m *Manager) makeRoom() {
	for len(m.sessions) >= maxSessions {
		var oldest *session
		for _, s := range m.sessions {
			if s.state != webpair.StateWaiting && (oldest == nil || s.created.Before(oldest.created)) {
				oldest = s
			}
		}
		if oldest == nil {
			return
		}
		m.remove(oldest.id, oldest)
	}
}

// View returns a readable session: one that is waiting and under 10 minutes old, or ended less
// than ReadableAfterEnd ago.
func (m *Manager) View(id string) (View, bool) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	now := m.now()
	m.sweep(now)
	s, ok := m.sessions[id]
	if !ok || !s.readable(now) {
		return View{}, false
	}

	return s.view(), true
}

func (s *session) view() View {
	return View{ID: s.id, BrowserDeviceID: s.deviceID, State: s.state, ConfirmationMAC: s.mac, Phone: s.phone}
}

// Cancel turns a waiting session into a cancelled one. An ended session that is still readable is
// left as it is. A session that is gone or expired is ErrExpired.
func (m *Manager) Cancel(id string) error {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	now := m.now()
	s, ok := m.sessions[id]
	if !ok || !s.readable(now) {
		return ErrExpired
	}
	if s.state == webpair.StateWaiting {
		m.end(s, webpair.StateCancelled, now)
	}

	return nil
}

func (m *Manager) end(s *session, state string, now time.Time) {
	s.state = state
	s.expiresAt = now.Add(ReadableAfterEnd)
	s.purgeAt = s.expiresAt.Add(retention)
}

// Registry is what completion needs from the store.
type Registry interface {
	Phone(ctx context.Context) (store.Phone, error)
	AddBrowser(ctx context.Context, browser store.NewBrowser) error
}

// Complete finishes a waiting session atomically: of two concurrent completions, one succeeds and
// the other gets ErrState. In order:
//   - no session, or an expired one: ErrExpired;
//   - not waiting: ErrState;
//   - the phone payload must equal the registered phone on decoded values: ErrPhoneMismatch;
//   - the store is asked again, in the insert's transaction, whether the installation is still the
//     one the session started on (a reset in another process makes it ErrExpired: the session
//     belongs to a dead installation) and whether fewer than 16 browsers are active
//     (ErrTooManyDevices);
//   - the browser row is inserted and the session marked completed, keeping the MAC and the phone
//     payload. The MAC is not checked; the server cannot.
func (m *Manager) Complete(ctx context.Context, id string, request webpair.CompleteRequest, registry Registry) error {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	now := m.now()
	s, ok := m.sessions[id]
	if !ok || !s.readable(now) {
		return ErrExpired
	}
	if s.state != webpair.StateWaiting {
		return ErrState
	}
	phone, err := registry.Phone(ctx)
	if errors.Is(err, store.ErrNotClaimed) {
		return ErrExpired
	}
	if err != nil {
		return err
	}
	registered := webpair.PhonePayload{
		InstallationID: phone.InstallationID, PhoneDeviceID: phone.DeviceID,
		PhoneInboxPublicKey: specenc.EncodeB64(phone.InboxKey), PhoneSigningPublicKey: specenc.EncodeB64(phone.SigningKey),
	}
	if !request.Phone.Equal(registered) {
		return ErrPhoneMismatch
	}
	signing, okSigning := specenc.DecodeB64(s.signingKey, 65)
	recipient, okRecipient := specenc.DecodeB64(s.recipientKey, 65)
	if !okSigning || !okRecipient {
		return errors.New("pairing: stored browser keys are not canonical")
	}
	err = registry.AddBrowser(ctx, store.NewBrowser{
		InstallationID: s.installationID, DeviceID: s.deviceID, Label: s.label,
		SigningKey: signing, RecipientKey: recipient, TokenSHA256: s.tokenHash,
	})
	switch {
	case errors.Is(err, store.ErrNotClaimed), errors.Is(err, store.ErrInstallationChanged):
		return ErrExpired
	case errors.Is(err, store.ErrTooManyBrowsers):
		return ErrTooManyDevices
	case err != nil:
		return err
	}
	s.mac, s.phone = request.ConfirmationMAC, request.Phone
	m.end(s, webpair.StateCompleted, now)

	return nil
}

// Authenticator returns an httpx.Authenticator that resolves the token of a session that is not
// completed to a KindPending principal carrying its pairing ID, and asks next about every other
// token. A completed session's token is an ordinary browser token in the store. A pending
// principal also comes back for an expired or cancelled session (within its retention), so that
// the handlers answer 404 pairing_expired and not 401.
func (m *Manager) Authenticator(next httpx.Authenticator) httpx.Authenticator {
	return pendingAuth{manager: m, next: next}
}

type pendingAuth struct {
	manager *Manager
	next    httpx.Authenticator
}

func (p pendingAuth) Authenticate(ctx context.Context, hash [sha256.Size]byte) (httpx.Principal, error) {
	m := p.manager
	m.mutex.Lock()
	m.sweep(m.now())
	if id, ok := m.byToken[hash]; ok {
		if s := m.sessions[id]; s != nil && s.state != webpair.StateCompleted {
			principal := httpx.Principal{Kind: httpx.KindPending, DeviceID: s.deviceID, PairingID: s.id}
			m.mutex.Unlock()

			return principal, nil
		}
	}
	m.mutex.Unlock()

	return p.next.Authenticate(ctx, hash)
}

// Clear drops every session, waiting or ended, and every pending token. A wipe calls it: the
// sessions belong to an installation that no longer exists.
func (m *Manager) Clear() {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	clear(m.sessions)
	clear(m.byToken)
}
