package main

import "testing"

func TestConfigureImageMarksRuntimeMetadataAsEmptyLayer(t *testing.T) {
	config := map[string]any{
		"history": []any{
			map[string]any{"created_by": "base layer"},
			map[string]any{"created_by": "base config", "empty_layer": true},
			map[string]any{"created_by": "application layer"},
		},
	}

	configureImage(&config)

	history := config["history"].([]any)
	last := history[len(history)-1].(map[string]any)
	if emptyLayer, ok := last["empty_layer"].(bool); !ok || !emptyLayer {
		t.Fatal("runtime metadata history entry must not claim an image layer")
	}
	if err := validateHistory(history, 2); err != nil {
		t.Fatalf("valid history/layer count rejected: %v", err)
	}
}

func TestValidateHistoryRejectsMoreNonEmptyEntriesThanLayers(t *testing.T) {
	history := []any{
		map[string]any{"created_by": "base layer"},
		map[string]any{"created_by": "app layer"},
		map[string]any{"created_by": "metadata without empty marker"},
	}
	if err := validateHistory(history, 2); err == nil {
		t.Fatal("expected mismatched history/layer count to be rejected")
	}
}
