package gps

import (
	"encoding/json"
	"testing"
)

// A backlog of 40 moving batches, 15 fixes each. Include validation and the
// database payload so allocation figures cover more than just serialization.
func BenchmarkTrackerUpload(b *testing.B) {
	batches := make([]any, MaxBatchesPerRequest)
	for i := range batches {
		pts := make([][]any, 15)
		for j := range pts {
			pts[j] = pt(now-1200+int64(i*30+j*2), 13.756331)
		}
		batches[i] = batch("moving", pts...)
	}
	raw, err := json.Marshal(map[string]any{"v": 1, "batches": batches})
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.SetBytes(int64(len(raw)))
	for b.Loop() {
		body, err := ParseBody(raw)
		if err != nil {
			b.Fatal(err)
		}
		for _, src := range body.Batches {
			value, err := ValidateBatch(src, now)
			if err != nil {
				b.Fatal(err)
			}
			if _, err = marshalPoints(value.Points); err != nil {
				b.Fatal(err)
			}
		}
	}
}
