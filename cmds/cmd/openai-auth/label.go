package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"

	"golang.org/x/term"
)

const labelUsage = "openai-auth label [--trend LABEL] [--cogikyo LABEL]"

func label(ctx context.Context, args []string) error {
	sources := make(map[string]string)
	for pair := range slices.Chunk(args, 2) {
		name, ok := strings.CutPrefix(pair[0], "--")
		payer := payers[name]
		if !ok || payer == "" || sources[payer] != "" || len(pair) != 2 ||
			strings.TrimSpace(pair[1]) == "" || strings.HasPrefix(pair[1], "--") {
			return errors.New("usage: " + labelUsage)
		}
		sources[payer] = pair[1]
	}
	if len(sources) == 0 {
		return errors.New("usage: " + labelUsage)
	}
	if sources[trend] == sources[cogikyo] || sources[trend] == cogikyo || sources[cogikyo] == trend {
		return errors.New("use distinct labels that do not belong to the other payer")
	}
	if !term.IsTerminal(int(os.Stdin.Fd())) || !term.IsTerminal(int(os.Stdout.Fd())) {
		return errors.New("run label in an interactive terminal")
	}
	dir, err := privateDir()
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	store, err := openStore(ctx, dir)
	if err != nil {
		return err
	}
	defer store.close()
	expected, err := store.connections(ctx)
	if err != nil {
		return err
	}
	changes, err := plan(expected, sources)
	if err != nil {
		return err
	}
	if len(changes) == 0 {
		fmt.Println("Requested labels already present.")
		return nil
	}
	for _, change := range changes {
		fmt.Printf("%q → %q\n", expected[change.index].Label, change.label)
	}
	if !confirm(ctx) {
		return errors.New("canceled; no labels changed")
	}
	if err := store.check(ctx, expected); err != nil {
		return err
	}
	for _, change := range changes {
		c := &expected[change.index]
		if err := store.rename(ctx, c.ID, change.label); err != nil {
			return err
		}
		c.Label = change.label
		if err := store.check(ctx, expected); err != nil {
			return err
		}
	}
	fmt.Println("Labels updated. Active sign-in unchanged.")
	return nil
}

type change struct {
	index int
	label string
}

func plan(connections []connection, sources map[string]string) ([]change, error) {
	seen := make(map[string]bool)
	for _, c := range connections {
		if seen[c.ID] {
			return nil, errors.New("duplicate OpenAI connection")
		}
		seen[c.ID] = true
	}
	var changes []change
	for _, payer := range []string{trend, cogikyo} {
		source, ok := sources[payer]
		if !ok {
			continue
		}
		index := -1
		for i, c := range connections {
			if c.Label != source && c.Label != payer {
				continue
			}
			if index != -1 {
				return nil, fmt.Errorf("duplicate or conflicting labels for %s", payer)
			}
			index = i
		}
		if index == -1 {
			return nil, fmt.Errorf("no matching OpenAI connection for %s", payer)
		}
		if connections[index].Label != payer {
			changes = append(changes, change{index, payer})
		}
	}
	return changes, nil
}

func confirm(ctx context.Context) bool {
	fmt.Print("Apply label changes? [y/N] ")
	answer := make(chan bool, 1)
	go func() {
		line, err := bufio.NewReader(os.Stdin).ReadString('\n')
		answer <- err == nil && strings.EqualFold(strings.TrimSpace(line), "y")
	}()
	select {
	case <-ctx.Done():
		return false
	case yes := <-answer:
		return yes
	}
}

func (s *server) check(ctx context.Context, expected []connection) error {
	actual, err := s.connections(ctx)
	if err != nil || !slices.Equal(actual, expected) {
		return errors.New("could not verify OpenAI labels and selection; check connections before retrying")
	}
	return nil
}
