package pipeline

import (
	"bufio"
	"encoding/base64"
	"errors"
	"io"
	"os"
)

type sourcePart struct {
	path, prefix, suffix string
	size                 int64
}

func partsFor(paths []string, mime string) ([]sourcePart, error) {
	parts := make([]sourcePart, 0, len(paths))
	for _, path := range paths {
		info, err := os.Stat(path)
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, errors.New("source is not a regular file")
		}
		prefix := `{"type":"image_url","image_url":{"url":"data:` + mime + `;base64,`
		suffix := `"}}`
		if mime == "application/pdf" {
			prefix = `{"type":"file","file":{"file_data":"data:application/pdf;base64,`
			suffix = `","format":"application/pdf"}}`
		}
		parts = append(parts, sourcePart{path, prefix, suffix, info.Size()})
	}
	return parts, nil
}

func streamBody(task ModelTask, parts []sourcePart) (io.ReadCloser, int64) {
	reader, writer := io.Pipe()
	length := int64(len(task.Prefix) + len(task.Suffix))
	for i, p := range parts {
		length += int64(len(p.prefix)+len(p.suffix)) + ((p.size+2)/3)*4
		if i > 0 {
			length++
		}
	}
	go func() {
		err := writeBody(writer, task, parts)
		writer.CloseWithError(err)
	}()
	return reader, length
}

func writeBody(destination io.Writer, task ModelTask, parts []sourcePart) error {
	out := bufio.NewWriterSize(destination, 64<<10)
	if _, err := io.WriteString(out, task.Prefix); err != nil {
		return err
	}
	for i, p := range parts {
		if i > 0 {
			if _, err := io.WriteString(out, ","); err != nil {
				return err
			}
		}
		if _, err := io.WriteString(out, p.prefix); err != nil {
			return err
		}
		f, err := os.Open(p.path)
		if err != nil {
			return err
		}
		encoder := base64.NewEncoder(base64.StdEncoding, out)
		_, err = io.CopyN(encoder, f, p.size)
		closeErr := encoder.Close()
		f.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		if _, err = io.WriteString(out, p.suffix); err != nil {
			return err
		}
	}
	_, err := io.WriteString(out, task.Suffix)
	if err != nil {
		return err
	}
	return out.Flush()
}
