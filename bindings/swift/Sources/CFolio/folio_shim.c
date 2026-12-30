/* Empty translation unit so SwiftPM builds CFolio cleanly as a C target.
 * Actual symbols are statically linked from libfolio.a / FolioCore.xcframework. */
#include "folio.h"

typedef int folio_cfolio_shim_t;
