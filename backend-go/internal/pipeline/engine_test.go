package pipeline

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestBridgeReadsPayloadsFromAdjacentReleases(t *testing.T) {
	t.Run("run request", func(t *testing.T) {
		const previous = `"bridge":"http://127.0.0.1:9999/session","token":"token","workspace":"workspace","directory":"/tmp/session"`
		want := RunRequest{
			Bridge: "http://127.0.0.1:9999/session", Token: "token",
			Workspace: "workspace", Directory: "/tmp/session",
		}

		for _, body := range []string{"{" + previous + "}", "{" + previous + `,"trace":{"request":"id"}}`} {
			var got RunRequest
			if err := json.Unmarshal([]byte(body), &got); err != nil {
				t.Fatal(err)
			}
			if got != want {
				t.Fatalf("run request = %+v, want %+v", got, want)
			}
		}
	})

	t.Run("next model task", func(t *testing.T) {
		const previous = `"cache_id":"source","url":"http://127.0.0.1:9000/v1/chat/completions","mime":"application/pdf","pages":[1],"timeout_ms":1000`
		want := ModelTask{CacheID: "source", URL: "http://127.0.0.1:9000/v1/chat/completions", Mime: "application/pdf", Pages: []int{1}, TimeoutMS: 1000}

		for _, extra := range []string{"", `,"source_hint":"pdf"`} {
			body := `{"stage":"extract","task":{` + previous + extra + "}}"
			var next step
			var got ModelTask
			if err := json.Unmarshal([]byte(body), &next); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(next.Task, &got); err != nil {
				t.Fatal(err)
			}
			if next.Stage != "extract" || !reflect.DeepEqual(got, want) {
				t.Fatalf("next stage = %s, task = %+v, want extract with %+v", next.Stage, got, want)
			}
		}
	})
}
