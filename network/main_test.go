package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
)

func TestPeerTransportIsRestrictedToTailnetApplicationEndpoint(t *testing.T) {
	for _, origin := range []string{"http://127.0.0.1", "http://169.254.169.254", "https://100.64.0.1", "http://100.128.0.1", "http://100.64.0.1:8799", "http://user:secret@100.64.0.1", "http://100.64.0.1/api/config", "http://100.64.0.1?key=secret", "http://example.com"} {
		called := false
		_, err := peerExchange(context.Background(), func(context.Context, string, string) (net.Conn, error) { called = true; return nil, nil }, origin, json.RawMessage(`{}`))
		if err == nil || called {
			t.Fatalf("accepted peer origin %q", origin)
		}
	}
}

func TestPeerTransportNeverFollowsRedirectsOrChangesApplicationPath(t *testing.T) {
	count := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		count++
		if req.Method != http.MethodPost || req.URL.Path != "/api/collaboration/peer" {
			t.Errorf("unexpected peer request %s %s", req.Method, req.URL.Path)
		}
		w.Header().Set("Location", "http://127.0.0.1/private")
		w.WriteHeader(http.StatusFound)
		_, _ = w.Write([]byte(`{"redirected":false}`))
	}))
	defer upstream.Close()
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		if address != "100.64.0.1:80" {
			t.Errorf("unexpected peer target %q", address)
		}
		return (&net.Dialer{}).DialContext(ctx, network, strings.TrimPrefix(upstream.URL, "http://"))
	}
	result, err := peerExchange(context.Background(), dial, "http://100.64.0.1", json.RawMessage(`{"signed":"opaque"}`))
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(result)
	if count != 1 || !strings.Contains(string(encoded), `"status":302`) {
		t.Fatalf("followed a redirect: %s", encoded)
	}
}

func TestPeerTransportBoundsResponses(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		_, _ = w.Write([]byte(`{"data":"` + strings.Repeat("x", 768*1024) + `"}`))
	}))
	defer upstream.Close()
	dial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, strings.TrimPrefix(upstream.URL, "http://"))
	}
	if _, err := peerExchange(context.Background(), dial, "http://100.64.0.1", json.RawMessage(`{}`)); err == nil {
		t.Fatal("accepted an oversized peer response")
	}
}

func TestProxyCannotTurnRemotePeerIntoLoopbackOwner(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if got := req.Header.Get("X-Forwarded-For"); got != "100.90.1.2" {
			t.Errorf("forwarded remote identity: %q", got)
		}
		if req.Header.Get("X-Forwarded-Proto") != "http" {
			t.Error("missing remote ingress marker")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	request := httptest.NewRequest("GET", "http://127.0.0.1:8799/api/bots", nil)
	request.RemoteAddr = "100.90.1.2:32100"
	request.Header.Set("X-Forwarded-For", "127.0.0.1")
	recorder := httptest.NewRecorder()
	networkProxy(target).ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("proxy status %d", recorder.Code)
	}
}

func TestRejectsNonlocalUpstreamBeforeStartingNetwork(t *testing.T) {
	for _, upstream := range []string{"https://evil.example", "http://127.0.0.1", "http://user:secret@127.0.0.1:8799", "http://127.0.0.1:8799/other"} {
		var out bytes.Buffer
		input := `{"stateDir":"unused","hostname":"fixture","upstream":"` + upstream + `"}` + "\n"
		if run(strings.NewReader(input), &out) == nil {
			t.Fatalf("accepted %q", upstream)
		}
		if out.Len() != 0 {
			t.Fatal("unexpected network response")
		}
	}
}

// fakePeers is an injectable exchange: each call announces itself and blocks
// until the test answers it, so the tests decide when every exchange ends.
type fakeCall struct {
	endpoint string
	ctx      context.Context
	reply    chan error
}

func fakePeers() (peerExchangeFunc, chan fakeCall) {
	calls := make(chan fakeCall)
	return func(ctx context.Context, endpoint string, _ json.RawMessage) (any, error) {
		call := fakeCall{endpoint: endpoint, ctx: ctx, reply: make(chan error)}
		calls <- call
		if err := <-call.reply; err != nil {
			return nil, err
		}
		return map[string]string{"peer": endpoint}, nil
	}, calls
}

// awaitCalls waits for the named exchanges to start, in any order. The
// deadline only turns a hang into a failure; it never decides an outcome.
func awaitCalls(t *testing.T, calls chan fakeCall, endpoints ...string) map[string]fakeCall {
	t.Helper()
	started := map[string]fakeCall{}
	for len(started) < len(endpoints) {
		select {
		case call := <-calls:
			started[call.endpoint] = call
		case <-time.After(5 * time.Second):
			t.Fatalf("exchanges did not start: have %d of %v", len(started), endpoints)
		}
	}
	for _, endpoint := range endpoints {
		if _, ok := started[endpoint]; !ok {
			t.Fatalf("exchange %q did not start", endpoint)
		}
	}
	return started
}

func awaitResponse(t *testing.T, out chan response) response {
	t.Helper()
	select {
	case r := <-out:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("no response emitted")
		return response{}
	}
}

func assertNoResponse(t *testing.T, out chan response) {
	t.Helper()
	select {
	case r := <-out:
		t.Fatalf("unexpected response %+v", r)
	default:
	}
}

func peerRequest(id int) request {
	return request{ID: id, Method: "peer", Endpoint: fmt.Sprintf("http://100.64.0.%d", id), Body: json.RawMessage(`{}`)}
}

// assertBothSlotsFree admits two blocking exchanges without a busy refusal,
// which is only possible when no earlier exchange still holds a slot, then
// lets them finish.
func assertBothSlotsFree(t *testing.T, gate *peerGate, out chan response, calls chan fakeCall, first int) {
	t.Helper()
	gate.dispatch(peerRequest(first))
	gate.dispatch(peerRequest(first + 1))
	assertNoResponse(t, out)
	started := awaitCalls(t, calls, peerRequest(first).Endpoint, peerRequest(first+1).Endpoint)
	for _, call := range started {
		call.reply <- nil
	}
	for range started {
		if r := awaitResponse(t, out); r.Error != "" {
			t.Fatalf("exchange failed: %+v", r)
		}
	}
}

// The Node side sends its next exchange as soon as it reads a reply. Here the
// emit for exchange 1 blocks until the test has dispatched exchange 3, which
// freezes the helper at the moment the reply has gone out. With the old
// ordering (slot released by a defer that ran after emit) exchange 1 still
// held its slot at that moment, so exchange 3 was refused busy every time.
// With the slot released before emit, exchange 3 is admitted.
func TestPeerGateAdmitsNextExchangeAsSoonAsAReplyIsEmitted(t *testing.T) {
	exchange, calls := fakePeers()
	out := make(chan response, 8)
	replied, resume := make(chan response, 1), make(chan struct{})
	gate := newPeerGate(2, 8*time.Second, exchange, func(r response) {
		if r.ID == 1 {
			replied <- r
			<-resume
			return
		}
		out <- r
	})
	gate.dispatch(peerRequest(1))
	gate.dispatch(peerRequest(2))
	started := awaitCalls(t, calls, peerRequest(1).Endpoint, peerRequest(2).Endpoint)
	started[peerRequest(1).Endpoint].reply <- nil
	if r := <-replied; r.Error != "" {
		t.Fatalf("exchange 1 failed: %+v", r)
	}

	gate.dispatch(peerRequest(3))
	assertNoResponse(t, out)
	third := awaitCalls(t, calls, peerRequest(3).Endpoint)

	close(resume)
	started[peerRequest(2).Endpoint].reply <- nil
	third[peerRequest(3).Endpoint].reply <- nil
	awaitResponse(t, out)
	awaitResponse(t, out)
	gate.wait()
}

func TestPeerGateRefusesAThirdConcurrentExchangeWithTheExactBusyText(t *testing.T) {
	exchange, calls := fakePeers()
	out := make(chan response, 8)
	gate := newPeerGate(2, 8*time.Second, exchange, func(r response) { out <- r })
	gate.dispatch(peerRequest(1))
	gate.dispatch(peerRequest(2))
	started := awaitCalls(t, calls, peerRequest(1).Endpoint, peerRequest(2).Endpoint)

	gate.dispatch(peerRequest(3))
	busy := awaitResponse(t, out)
	if busy.ID != 3 || busy.Error != "Shared group transport is busy. Retry later." || busy.Result != nil {
		t.Fatalf("third exchange was not refused busy: %+v", busy)
	}
	select {
	case call := <-calls:
		t.Fatalf("refused exchange was still sent to %q", call.endpoint)
	default:
	}

	for _, call := range started {
		call.reply <- nil
	}
	awaitResponse(t, out)
	awaitResponse(t, out)
	gate.wait()
}

func TestPeerGateReleasesTheSlotAfterAFailedExchange(t *testing.T) {
	exchange, calls := fakePeers()
	out := make(chan response, 8)
	gate := newPeerGate(2, 8*time.Second, exchange, func(r response) { out <- r })
	gate.dispatch(peerRequest(1))
	awaitCalls(t, calls, peerRequest(1).Endpoint)[peerRequest(1).Endpoint].reply <- errors.New("peer unreachable")
	if r := awaitResponse(t, out); r.ID != 1 || r.Error != "Could not exchange shared group data." {
		t.Fatalf("failed exchange reply: %+v", r)
	}

	assertBothSlotsFree(t, gate, out, calls, 2)
	gate.wait()
}

func TestPeerGateReleasesTheSlotAfterATimedOutExchange(t *testing.T) {
	exchange, calls := fakePeers()
	out := make(chan response, 8)
	gate := newPeerGate(2, time.Millisecond, exchange, func(r response) { out <- r })
	gate.dispatch(peerRequest(1))
	call := awaitCalls(t, calls, peerRequest(1).Endpoint)[peerRequest(1).Endpoint]
	<-call.ctx.Done()
	call.reply <- call.ctx.Err()
	if r := awaitResponse(t, out); r.ID != 1 || r.Error != "Could not exchange shared group data." {
		t.Fatalf("timed out exchange reply: %+v", r)
	}

	gate.timeout = 8 * time.Second
	assertBothSlotsFree(t, gate, out, calls, 2)
	gate.wait()
}

func TestSelfOnlineFollowsThisComputerAndNotItsPeers(t *testing.T) {
	peers := map[key.NodePublic]*ipnstate.PeerStatus{key.NewNode().Public(): {Online: true}}
	for name, test := range map[string]struct {
		self *ipnstate.PeerStatus
		want bool
	}{
		"online":  {&ipnstate.PeerStatus{Online: true}, true},
		"offline": {&ipnstate.PeerStatus{Online: false}, false},
		"unknown": {nil, false},
	} {
		if got := selfOnline(&ipnstate.Status{BackendState: "Running", Self: test.self, Peer: peers}); got != test.want {
			t.Errorf("%s: got %v, want %v", name, got, test.want)
		}
	}
}
