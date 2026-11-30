/* Stub <termios.h> for wasm32-wasi: Spin only uses it to poll the keyboard
 * when a model reads from STDIN, which this build does not support. */
#ifndef SPIN_WASI_TERMIOS_H
#define SPIN_WASI_TERMIOS_H
struct termios { unsigned c_lflag; unsigned char c_cc[32]; };
#define ICANON 2
#define ECHO 8
#define ISIG 1
#define VMIN 6
#define VTIME 5
#define TCSANOW 0
static inline int tcgetattr(int fd, struct termios *t) { (void)fd; (void)t; return -1; }
static inline int tcsetattr(int fd, int a, const struct termios *t) { (void)fd; (void)a; (void)t; return -1; }
#endif
