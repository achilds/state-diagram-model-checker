/* system() replacement for Spin on wasm32-wasi.
 *
 * Spin shells out for exactly one thing we need: running the C preprocessor
 * over the model, as   <cpp ...> "infile" > "outfile".
 * There is no cpp in the browser, and the Promela this app generates has no
 * macros, so that step becomes a plain file copy. Anything else fails.
 */
#include <stdio.h>
#include <string.h>

static int
last_two_quoted(const char *cmd, char *in, char *out, size_t n)
{	const char *q[4];
	int k = 0;
	const char *p;

	/* collect the positions of the last four double quotes */
	for (p = cmd; *p; p++)
	{	if (*p == '"')
		{	if (k < 4)
			{	q[k++] = p;
			} else
			{	q[0] = q[1]; q[1] = q[2]; q[2] = q[3]; q[3] = p;
	}	}	}
	if (k < 4
	||  (size_t)(q[1] - q[0]) > n
	||  (size_t)(q[3] - q[2]) > n)
	{	return 0;
	}
	memcpy(in, q[0] + 1, (size_t)(q[1] - q[0] - 1));
	in[q[1] - q[0] - 1] = '\0';
	memcpy(out, q[2] + 1, (size_t)(q[3] - q[2] - 1));
	out[q[3] - q[2] - 1] = '\0';
	return strchr(q[1], '>') != NULL && strchr(q[1], '>') < q[2];
}

int
spin_wasi_system(const char *cmd)
{	char in[1024], out[1024], buf[4096];
	FILE *fi, *fo;
	size_t n;

	if (!last_two_quoted(cmd, in, out, sizeof(in) - 1))
	{	fprintf(stderr, "spin(wasm): cannot run external command: %s\n", cmd);
		return 1;
	}
	if (!(fi = fopen(in, "r")))
	{	fprintf(stderr, "spin(wasm): cannot open %s\n", in);
		return 1;
	}
	if (!(fo = fopen(out, "w")))
	{	fclose(fi);
		fprintf(stderr, "spin(wasm): cannot create %s\n", out);
		return 1;
	}
	while ((n = fread(buf, 1, sizeof(buf), fi)) > 0)
	{	fwrite(buf, 1, n, fo);
	}
	fclose(fi);
	fclose(fo);
	return 0;
}
